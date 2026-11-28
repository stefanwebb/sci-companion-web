// Script and text commands: compile / decompile / disassemble, script project tasks (new script, convert
// syntax, outline, find in files), and targeted edits of text, message and vocabulary resources.
// See cli/registry.js for defineCommand().

import { isAbsolute, relative, resolve, sep } from 'node:path';
import { defineCommand } from '../registry.js';
import { selectResources } from '../selectors.js';
import { systemIncludes } from '../assets.js';
import { CliError, UsageError } from '../errors.js';
import { ResourceType, resourceInfo, parsePatchFileName } from '../../src/lib/core/resource-types.js';
import {
  compileScript, compileAll, listScriptSources, createNewScript, suggestScriptNumber, getScriptOutline,
} from '../../src/lib/script/compiler/index.js';
import { decompileScript, decompileGame, assignScriptNames } from '../../src/lib/script/decompiler/index.js';
import { isHeaderFilename } from '../../src/lib/script/syntax/index.js';
import {
  findScriptSource, createRoomMessage, findInFiles, findInResources, collectSourceSaids,
} from '../../src/lib/script/project-tasks.js';
import { convertNewGameSyntax } from '../../src/lib/project/new-game.js';
import {
  disassembleGameScript, scriptLookups, resetScriptLookups,
} from '../../src/lib/convert/scripts.js';
import {
  escapeTextLine, unescapeTextLine, messageNameSources, resolveMessageValue, gameMessageVersion, vocabClassText,
} from '../../src/lib/convert/text.js';
import { readText, writeText, createText } from '../../src/lib/resources/text.js';
import {
  readMessage, writeMessage, createMessage, createMessageEntry, validateMessage, getMessageProperties, DEFAULT_TALKER,
} from '../../src/lib/resources/message.js';
import {
  loadMessageSources, saveNounsAndCases, saveVerbs, saveTalkers, addDefine, applyMandatoryPrefix, isValidDefineName,
  indexOfDefineName, nextFreeDefineValue, indexOfDefineValue, valueToName,
} from '../../src/lib/resources/message-source.js';
import {
  readVocab000, writeVocab000, buildVocabIndex, lookupWord, getGroupWords, getGroupClass, listGroups, parseWordClassString,
  addWordGroup, addWordToGroup, addSynonym, removeWord, removeGroup, renameWord, setGroupClass, wordClassInfo,
} from '../../src/lib/resources/vocab000.js';
import { validateSaid, validateSaids } from '../../src/lib/resources/said.js';

const SCRIPTS = 'Scripts';
const TEXT = 'Text, messages & vocabulary';

const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

// ---- shared helpers ------------------------------------------------------------------------------

/** "file(line,col): message" (warnings say so). */
function formatMessage(e) {
  const where = e.file ? `${e.file}${e.line ? `(${e.line},${e.col ?? 1})` : ''}: ` : '';
  return `${where}${e.severity === 'warning' ? 'warning: ' : ''}${e.message}`;
}

function cleanMessage(e) {
  return { file: e.file, line: e.line, col: e.col, length: e.length, severity: e.severity ?? 'error', message: e.message };
}

/**
 * A source file named on the command line: a path inside the game folder (relative to it or to the current
 * folder, or absolute), a bare script title (Main, Main.sc), or a script by number / selector (0, script:0).
 * @returns {string} the game-relative path
 */
function resolveSourcePath(game, gameDir, arg) {
  const candidates = [arg, `src/${arg}`, `src/${arg}.sc`];
  // A path given relative to the current folder (or absolute) that lies inside the game folder.
  const full = resolve(arg);
  const rel = relative(gameDir, full);
  if (!rel.startsWith('..') && !isAbsolute(rel)) candidates.unshift(rel.split(sep).join('/'));
  for (const c of candidates) {
    const found = c && game.findFile(c);
    if (found) return found;
  }
  const scriptSel = /^(?:script:)?(\d+)$/i.exec(arg);
  if (scriptSel) {
    const path = findScriptSource(game, Number(scriptSel[1]));
    if (path) return path;
    throw new UsageError(`Script ${scriptSel[1]} has no source file in src/ (decompile it first: "decompile ${scriptSel[1]}")`);
  }
  throw new UsageError(`No source file "${arg}" in the game folder. Give a path like src/Main.sc, or a script title or number`);
}

/** A resource of one type named by number, `type:number`, patch file name or game.ini name. */
function resolveNumber(game, type, arg, { mustExist = true } = {}) {
  const typeId = resourceInfo[type].id;
  if (arg === undefined || arg === '') throw new UsageError(`Say which ${typeId} resource, e.g. ${typeId}:0 or just 0`);
  const text = String(arg);
  const selector = /^\d+$/.test(text) || (!text.includes(':') && !parsePatchFileName(text)) ? `${typeId}:${text}` : text;
  const list = selectResources(game, [selector], { allowMissing: !mustExist });
  if (list.length !== 1 || list[0].type !== type) throw new UsageError(`"${text}" must name one ${typeId} resource (e.g. ${typeId}:0)`);
  return list[0].number;
}

/** Script resource numbers from SCRIPT arguments (numbers, names, script:0-10 ...). */
function resolveScripts(game, args) {
  const out = [];
  for (const arg of args) {
    const selector = /^\d+$/.test(arg) || !/[:.]/.test(arg) ? `script:${arg}` : arg;
    for (const { type, number } of selectResources(game, [selector])) {
      if (type !== ResourceType.Script) throw new UsageError(`"${arg}" is not a script`);
      out.push(number);
    }
  }
  return [...new Set(out)];
}

/** Text given on the command line: escapes (\n, \t, \\, \xHH) are interpreted unless `raw`. */
function cliText(value, raw, what = 'text') {
  if (value === undefined) return undefined;
  if (raw) return value;
  try {
    return unescapeTextLine(String(value)).text;
  } catch (e) {
    throw new UsageError(`${what}: ${e.message} (or pass --raw to take it literally)`);
  }
}

// ---- compile -------------------------------------------------------------------------------------

defineCommand({
  name: 'compile',
  group: SCRIPTS,
  summary: 'Compile script sources into script resources (all of them by default)',
  usage: 'compile [FILE...] [--all] [--purge-class-table]',
  description: `Compiles the given source files (src/Main.sc, Main, or a script number), or every script of the game
in dependency order when none are given (or with --all), as "Compile all" does. Writes the script (and heap)
resources, src/<Name>.sco, vocab 996 / 997 when they change, and the script names in game.ini.
Problems are printed as file(line,col): message; any error makes the exit code 1. With --json, data.errors
holds { file, line, col, length, severity, message } for each.`,
  args: [{ name: 'FILE', description: 'Source files to compile (default: all)' }],
  options: {
    all: { type: 'boolean', description: 'Compile every script (the default when no files are given)' },
    'purge-class-table': { type: 'boolean', description: 'First drop class table entries of classes that no longer exist ("Rebuild class table"); compiles everything' },
  },
  game: 'write',
  examples: ['compile', 'compile src/rm001.sc --json', 'compile Main rm001', 'compile --all --purge-class-table'],
  async run({ game, gameDir, args, opts, log }) {
    const includes = await systemIncludes();
    const results = [];
    const errors = [];
    if (opts.all || opts.purgeClassTable || !args.length) {
      log(`Compiling ${plural(listScriptSources(game).length, 'script')}…`);
      const all = compileAll(game, { includes, purgeClassTable: !!opts.purgeClassTable });
      results.push(...all.results);
      errors.push(...all.errors);
    } else {
      const paths = [...new Set(args.map((a) => resolveSourcePath(game, gameDir, a)))];
      for (const path of paths) if (isHeaderFilename(path)) throw new UsageError(`${path} is a header; headers can't be compiled (compile the scripts that include it)`);
      const known = new Set(listScriptSources(game).map((s) => s.path.toLowerCase()));
      const inProject = paths.filter((p) => known.has(p.toLowerCase()));
      if (inProject.length) {
        const all = compileAll(game, { includes, paths: inProject });
        results.push(...all.results);
        errors.push(...all.errors);
      }
      for (const path of paths.filter((p) => !known.has(p.toLowerCase()))) {
        const result = compileScript(game, path, { includes });
        results.push(result);
        errors.push(...result.errors);
      }
    }
    resetScriptLookups(game);
    const failed = results.filter((r) => !r.ok);
    const compiled = results.map((r) => ({
      path: r.path,
      script: r.scriptNumber === 0xffff ? null : r.scriptNumber,
      ok: r.ok,
      size: r.ok ? r.outputs.script.length + (r.outputs.heap?.length ?? 0) : null,
      errors: r.errors.filter((e) => e.severity !== 'warning').length,
      warnings: r.errors.filter((e) => e.severity === 'warning').length,
    }));
    const errorCount = errors.filter((e) => e.severity !== 'warning').length;
    const ok = failed.length === 0 && errorCount === 0;
    const summary = ok
      ? `Compiled ${plural(results.length, 'script')}${errors.length ? ` (${plural(errors.length, 'warning')})` : ''}.`
      : `${failed.length} of ${plural(results.length, 'script')} failed to compile (${plural(errorCount, 'error')}). Scripts with errors were not changed.`;
    return {
      ok,
      data: { ok, compiled, errors: errors.map(cleanMessage) },
      text: [...errors.map(formatMessage), summary].join('\n'),
    };
  },
});

// ---- decompile -----------------------------------------------------------------------------------

function iniHasScriptNames(game) {
  return [...game.ini.entries('Script')].some(([key]) => /^n\d+$/i.test(key));
}

defineCommand({
  name: 'decompile',
  group: SCRIPTS,
  summary: 'Decompile script resources to source files (src/<Name>.sc + .sco), or print one',
  usage: 'decompile [SCRIPT...] [--all] [--stdout] [--name NAME] [--force]',
  description: `Reconstructs SCI Script source (Sierra syntax) from compiled scripts, as the app's decompiler does:
writes src/<Name>.sc and src/<Name>.sco for each script, game.sh / Decompiler.ini when missing, and script names
in game.ini (worked out from the scripts when game.ini has none). Variable names are invented; code that can't
be structured is emitted as (asm ...) blocks.
--all decompiles every script that has no source yet (with --force: every script). A script that already has a
source file is only overwritten with --force. --stdout prints the source of one script without writing anything.`,
  args: [{ name: 'SCRIPT', description: 'Scripts by number, name or selector (12, Main, script:100-200)' }],
  options: {
    all: { type: 'boolean', description: 'Every script without a source file (with --force: every script)' },
    stdout: { type: 'boolean', description: 'Print the source of the (single) script instead of writing files' },
    name: { type: 'string', description: 'Name for the script (single script only): the source becomes src/NAME.sc' },
    force: { type: 'boolean', description: 'Overwrite existing source files' },
    'keep-operator-nesting': { type: 'boolean', description: 'Keep (+ (+ a b) c) as is, so recompiling gives the original instruction order' },
    asm: { type: 'boolean', description: 'Disassemble every function into (asm ...) blocks instead of structuring it' },
  },
  game: 'write',
  examples: ['decompile 100 --stdout', 'decompile 100 --name Garden', 'decompile --all', 'decompile script:900-999 --force --json'],
  async run({ game, args, opts, log }) {
    if (!args.length && !opts.all) throw new UsageError('Say which scripts to decompile (e.g. "decompile 12"), or use --all');
    const lookups = scriptLookups(game);
    const decompileOptions = { keepOperatorNesting: !!opts.keepOperatorNesting, asm: !!opts.asm };
    let numbers;
    if (args.length) numbers = resolveScripts(game, args);
    else numbers = lookups.getScriptNumbers().filter((n) => opts.force || !findScriptSource(game, n));

    if (opts.stdout) {
      if (numbers.length !== 1) throw new UsageError(`--stdout prints one script, but ${numbers.length} were selected`);
      const result = decompileScript(game, numbers[0], { ...decompileOptions, lookups });
      if (!result.script) throw new CliError(result.warnings[result.warnings.length - 1] ?? `Script ${numbers[0]} could not be decompiled`, { code: 'decompile-failed' });
      for (const w of result.warnings.slice(0, 20)) log(`warning: script ${numbers[0]}: ${w}`);
      return { data: { script: numbers[0], name: result.name, text: result.text, warnings: result.warnings, stats: result.stats }, text: result.text };
    }
    if (!numbers.length) return { data: { written: [], results: [], errors: [] }, text: 'Every script already has a source file (use --force to decompile them again).' };
    if (opts.name !== undefined) {
      if (numbers.length !== 1) throw new UsageError('--name names one script');
      if (!/^[A-Za-z_]\w*$/.test(opts.name)) throw new UsageError('Names may use letters, digits and underscores, and can\'t start with a digit');
    }
    if (!opts.force) {
      const existing = numbers.map((n) => [n, findScriptSource(game, n)]).filter(([, p]) => p);
      if (existing.length) {
        throw new CliError(`${existing.map(([n, p]) => `script ${n} (${p})`).join(', ')} already ${existing.length === 1 ? 'has a source file' : 'have source files'}. Add --force to overwrite.`, { code: 'exists' });
      }
    }
    // Names: the ones in game.ini, else worked out from the scripts (and written to game.ini).
    let scriptNames;
    if (opts.name !== undefined) {
      scriptNames = iniHasScriptNames(game) ? new Map() : assignScriptNames(game, lookups);
      scriptNames.set(numbers[0], opts.name);
    }
    const language = game.ini.get('Game', 'Language', null);
    log(`Decompiling ${plural(numbers.length, 'script')}…`);
    const result = decompileGame(game, { ...decompileOptions, lookups, write: true, scripts: numbers, ...(scriptNames ? { scriptNames } : {}) });
    if (scriptNames) {
      for (const [n, name] of scriptNames) if (!game.getResourceName(ResourceType.Script, n)) game.ini.set('Script', `n${String(n).padStart(3, '0')}`, name);
      if (opts.name !== undefined) game.ini.set('Script', `n${String(numbers[0]).padStart(3, '0')}`, opts.name);
    }
    // Decompiling a few scripts of a game whose sources use SCI Studio syntax doesn't switch the game over.
    if (!opts.all && language !== null && language !== 'sci') game.ini.set('Game', 'Language', language);
    game.writeTextFile(game.findFile('game.ini') ?? 'game.ini', game.ini.toString());
    resetScriptLookups(game);
    const results = [...result.results].map(([n, r]) => ({
      script: n,
      name: result.scriptNames.get(n) ?? game.getResourceName(ResourceType.Script, n) ?? r.name,
      ok: !!r.script,
      functions: r.stats.functions,
      fallback: r.stats.fallback,
      warnings: r.warnings,
    }));
    for (const r of results) for (const w of r.warnings.slice(0, 10)) log(`warning: script ${r.script}: ${w}`);
    const written = [...new Set(result.written)].sort();
    const ok = result.errors.length === 0;
    const text = [
      `Decompiled ${plural(results.filter((r) => r.ok).length, 'script')} (${result.stats.functions} functions${result.stats.fallback ? `, ${result.stats.fallback} left as assembly` : ''}).`,
      ...results.filter((r) => r.ok).map((r) => `  script ${r.script} → src/${r.name}.sc`),
      ...result.errors.map((e) => `error: script ${e.scriptNumber}: ${e.message}`),
    ].join('\n');
    return { ok, data: { written, results, errors: result.errors, stats: result.stats }, text };
  },
});

// ---- disasm / outline / find ---------------------------------------------------------------------

defineCommand({
  name: 'disasm',
  group: SCRIPTS,
  summary: 'Print the disassembly of a compiled script',
  usage: 'disasm SCRIPT',
  description: 'SCI Companion\'s listing format: strings, saids, local variables, objects with their methods, exported and local procedures. Same as "extract script:N --format asm --stdout".',
  args: [{ name: 'SCRIPT', description: 'Script number, name or selector' }],
  game: 'read',
  examples: ['disasm 0', 'disasm Main > main.asm'],
  async run({ game, args }) {
    if (args.length !== 1) throw new UsageError('Give one script, e.g. "disasm 0"');
    const number = resolveNumber(game, ResourceType.Script, args[0]);
    try {
      const text = disassembleGameScript(game, number);
      return { data: { script: number, text }, text };
    } catch (e) {
      throw new CliError(e.message, { code: 'unreadable' });
    }
  },
});

defineCommand({
  name: 'outline',
  group: SCRIPTS,
  summary: 'List the classes, instances, procedures and methods of a source file with their lines',
  usage: 'outline FILE',
  args: [{ name: 'FILE', description: 'A source file (src/Main.sc, Main, or a script number)' }],
  game: 'read',
  examples: ['outline src/Main.sc', 'outline rm001 --json'],
  async run({ game, gameDir, args }) {
    if (args.length !== 1) throw new UsageError('Give one source file, e.g. "outline src/Main.sc"');
    const path = resolveSourcePath(game, gameDir, args[0]);
    const entries = getScriptOutline(game.readTextFile(path), { filename: path }).map(({ offset, ...e }) => e);
    const text = entries.length
      ? entries.map((e) => `${String(e.line).padStart(5)}-${String(e.endLine).padEnd(5)} ${e.kind.padEnd(9)} ${e.parent ? `${e.parent}::` : ''}${e.name}`).join('\n')
      : `${path}: nothing to outline.`;
    return { data: { path, entries }, text };
  },
});

defineCommand({
  name: 'find',
  group: SCRIPTS,
  summary: 'Search the game\'s source files (and, with --resources, its text and message strings) for text',
  usage: 'find QUERY [--resources | --only-resources] [--regex] [--case-sensitive] [--whole-word] [--path PREFIX]',
  description: `Lists every match as path:line:col: line. Case-insensitive unless --case-sensitive. --whole-word: the match
may not touch letters, digits, _ or -. Source files are .sc .sh .shm .shp .txt .ini. What the player reads in game
lives in text and message resources, not in files: add --resources to search those too (matches are listed as
text:N #index / message:N #index with noun/verb/case/sequence), or --only-resources to search nothing else.`,
  args: [{ name: 'QUERY', description: 'Text (or a JavaScript regular expression with --regex)' }],
  options: {
    regex: { type: 'boolean', description: 'QUERY is a regular expression' },
    'case-sensitive': { type: 'boolean', description: 'Match case' },
    'whole-word': { type: 'boolean', description: 'Whole words only' },
    path: { type: 'string', description: 'Only files whose path starts with this (e.g. src/ or src/rm)' },
    resources: { type: 'boolean', description: 'Also search the strings of text and message resources' },
    'only-resources': { type: 'boolean', description: 'Search only text and message resources' },
    limit: { type: 'number', description: 'Stop after this many matches', default: 2000 },
  },
  game: 'read',
  examples: ['find gEgo', 'find "setScript:" --path src/rm', 'find "N_[A-Z]+" --regex --case-sensitive --json'],
  async run({ game, args, opts }) {
    if (args.length !== 1) throw new UsageError('Give one search query (quote it if it has spaces)');
    const search = { regex: opts.regex, caseSensitive: opts.caseSensitive, wholeWord: opts.wholeWord, maxResults: opts.limit };
    let result = { matches: [], truncated: false };
    let inResources = { matches: [], truncated: false };
    try {
      if (!opts.onlyResources) result = findInFiles(game, args[0], search);
      if (opts.resources || opts.onlyResources) inResources = findInResources(game, args[0], search);
    } catch (e) {
      throw new UsageError(e.message);
    }
    let { matches } = result;
    if (opts.path) matches = matches.filter((m) => m.path.toLowerCase().startsWith(opts.path.toLowerCase()));
    const files = new Set(matches.map((m) => m.path)).size;
    const escape = (t) => t.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
    const lines = [
      ...matches.map((m) => `${m.path}:${m.line}:${m.col}: ${m.text.trim()}`),
      ...inResources.matches.map((m) => `${m.resource} #${m.index}${m.type === 'message' ? ` (noun ${m.noun}, verb ${m.verb}, case ${m.condition}, seq ${m.sequence})` : ''}: ${escape(m.text)}`),
    ];
    const total = matches.length + inResources.matches.length;
    const truncated = result.truncated || inResources.truncated;
    const where = [opts.onlyResources ? null : plural(files, 'file'), opts.resources || opts.onlyResources ? plural(new Set(inResources.matches.map((m) => m.resource)).size, 'resource') : null].filter(Boolean).join(' and ');
    const text = total
      ? `${lines.join('\n')}\n${plural(total, 'match', 'matches')} in ${where}${truncated ? ' (stopped at --limit)' : ''}.`
      : `Nothing found for "${args[0]}"${opts.resources || opts.onlyResources ? '' : ' in the source files (add --resources to search text and message resources too)'}.`;
    return { data: { query: args[0], matches, resourceMatches: inResources.matches, truncated }, text };
  },
});

// ---- new-script / convert-syntax -------------------------------------------------------------------

defineCommand({
  name: 'new-script',
  group: SCRIPTS,
  summary: 'Create a new room or script source file and compile it',
  usage: 'new-script [--kind room|script] [--number N] [--name NAME] [--picture N]',
  description: `As the app's New Room / New Script: writes src/<Name>.sc in the game's script syntax (plus the room's
message header msg/N.shm and polygon file when the game uses them), names the script in game.ini, creates the
room's message resource (SCI1.1) and compiles the script. The number defaults to the first free one (rooms start
at 100 in SCI1.1 games); a room's name defaults to rmNNN.`,
  options: {
    kind: { type: 'string', choices: ['room', 'script'], description: 'room: a location with a room instance; script: an empty script', default: 'room' },
    number: { type: 'number', description: 'Script number (default: the first free one)' },
    name: { type: 'string', description: 'Script name, used for src/NAME.sc (required for --kind script)' },
    picture: { type: 'number', description: 'Rooms: the pic to show (default: the pic with the room\'s number, else the first pic)' },
    force: { type: 'boolean', description: 'Overwrite an existing source file of that name' },
    compile: { type: 'boolean', description: 'Compile the new script (--no-compile to skip)', default: true },
  },
  game: 'write',
  examples: ['new-script --kind room --number 110 --name Garden --picture 110', 'new-script --kind script --name Utils --number 50 --json'],
  async run({ game, opts, log }) {
    const kind = opts.kind;
    const number = opts.number ?? suggestScriptNumber(game, { kind });
    if (!Number.isInteger(number) || number < 0 || number > game.maxResourceNumber) throw new UsageError(`The script number must be a whole number from 0 to ${game.maxResourceNumber}`);
    if (game.has(ResourceType.Script, number)) throw new CliError(`Script ${number} already exists. Choose another --number (the first free one is ${suggestScriptNumber(game, { kind })}).`, { code: 'exists' });
    const name = opts.name?.trim() || undefined;
    if (kind === 'script' && !name) throw new UsageError('Give the script a --name');
    if (name && !/^[A-Za-z_]\w*$/.test(name)) throw new UsageError('Names may use letters, digits and underscores, and can\'t start with a digit');
    let picture = opts.picture;
    if (picture === undefined && kind === 'room') picture = game.has(ResourceType.Pic, number) ? number : (game.list(ResourceType.Pic)[0]?.number ?? number);
    let created;
    try {
      created = createNewScript(game, {
        kind, number, name, picture, messages: game.version.SupportsMessages, polygons: game.version.UsesPolygons,
      });
    } catch (e) {
      throw new UsageError(e.message);
    }
    if (game.hasFile(created.path) && !opts.force) throw new CliError(`${created.path} already exists. Add --force to replace it, or choose another --name.`, { code: 'exists' });
    const files = [game.writeTextFile(created.path, created.text)];
    for (const file of created.files ?? []) if (!game.hasFile(file.path)) files.push(game.writeTextFile(file.path, file.text));
    game.setResourceName(ResourceType.Script, created.number, created.name);
    let message = null;
    if (kind === 'room' && game.version.SupportsMessages && !game.has(ResourceType.Message, created.number)) {
      try {
        message = createRoomMessage(game, created.number, created.name);
      } catch (e) {
        log(`warning: could not create the room's message resource: ${e.message}`);
      }
    }
    const data = { path: created.path, number: created.number, name: created.name, kind, files, message, compile: null };
    const lines = [`Created ${files.join(', ')}${message !== null ? ` and message:${message}` : ''}.`];
    let ok = true;
    if (opts.compile) {
      const result = compileScript(game, created.path, { includes: await systemIncludes() });
      resetScriptLookups(game);
      ok = result.ok;
      data.compile = { ok: result.ok, errors: result.errors.map(cleanMessage) };
      lines.push(...result.errors.map(formatMessage), result.ok ? `Compiled script ${result.scriptNumber}.` : 'The new script did not compile.');
    }
    return { ok, data, text: lines.join('\n') };
  },
});

defineCommand({
  name: 'convert-syntax',
  group: SCRIPTS,
  summary: 'Convert the game\'s SCI Studio syntax sources to Sierra syntax',
  usage: 'convert-syntax',
  description: `Converts every script, header (src/*.sh), message header (msg/*.shm) and polygon file (poly/*.shp) that
is in SCI Studio syntax to Sierra syntax (SCI Script), as the app does for new games, and sets Language=sci in
game.ini. Files with syntax errors are left alone and reported (exit code 1). Use --backup to keep the originals.`,
  game: 'write',
  examples: ['convert-syntax', 'convert-syntax --backup --json'],
  async run({ game }) {
    const result = await convertNewGameSyntax(game);
    const errors = result.errors.map(cleanMessage);
    const ok = errors.length === 0;
    const text = [
      `Converted ${plural(result.converted.length, 'file')} to Sierra syntax.`,
      ...result.warnings.map((w) => `${w.file}: warning: ${w.message}`),
      ...result.errors.map(formatMessage),
      ...(ok ? [] : [`${plural(new Set(errors.map((e) => e.file)).size, 'file')} could not be converted.`]),
    ].join('\n');
    return { ok, data: { converted: result.converted, warnings: result.warnings, errors }, text };
  },
});

// ---- text ----------------------------------------------------------------------------------------

function loadText(game, number) {
  const bytes = game.getData(ResourceType.Text, number);
  return bytes ? readText(bytes, game.version) : null;
}

function textIndex(model, value, number) {
  const index = Number(value);
  if (!Number.isInteger(index) || index < 0) throw new UsageError(`"${value}" is not a string index (0, 1, 2 …)`);
  if (index >= model.strings.length) throw new CliError(`text:${number} has ${plural(model.strings.length, 'string')}; there is no index ${index}`, { code: 'not-found' });
  return index;
}

const textLines = (model) => model.strings.map((s, i) => `${i}\t${escapeTextLine(s)}`).join('\n');
const RAW_OPTION = { raw: { type: 'boolean', description: 'Take the text literally (by default \\n, \\t, \\\\ and \\xHH are escapes)' } };

defineCommand({
  name: 'text show',
  group: TEXT,
  summary: 'Show the strings of a text resource (escaped, one per line, with their index)',
  usage: 'text show TEXT [INDEX]',
  args: [{ name: 'TEXT', description: 'Text resource: 5, text:5 or a name' }, { name: 'INDEX', description: 'Only this string' }],
  game: 'read',
  examples: ['text show 100', 'text show text:100 3 --json'],
  async run({ game, args }) {
    const number = resolveNumber(game, ResourceType.Text, args[0]);
    const model = loadText(game, number);
    if (args[1] !== undefined) {
      const index = textIndex(model, args[1], number);
      return { data: { resource: `text:${number}`, index, text: model.strings[index] }, text: escapeTextLine(model.strings[index]) };
    }
    return { data: { resource: `text:${number}`, strings: model.strings.map((text, index) => ({ index, text })) }, text: textLines(model) || `text:${number} has no strings.` };
  },
});

defineCommand({
  name: 'text set',
  group: TEXT,
  summary: 'Replace one string of a text resource',
  usage: 'text set TEXT INDEX STRING [--raw]',
  args: [{ name: 'TEXT', description: 'Text resource' }, { name: 'INDEX', description: 'String index' }, { name: 'STRING', description: 'The new text' }],
  options: RAW_OPTION,
  game: 'write',
  examples: ['text set 100 2 "You see a tree.\\nIt is tall."'],
  async run({ game, args, opts }) {
    if (args.length !== 3) throw new UsageError('Usage: text set TEXT INDEX STRING');
    const number = resolveNumber(game, ResourceType.Text, args[0]);
    const model = loadText(game, number);
    const index = textIndex(model, args[1], number);
    const old = model.strings[index];
    model.strings[index] = cliText(args[2], opts.raw);
    game.put(ResourceType.Text, number, writeText(model, game.version));
    return { data: { resource: `text:${number}`, index, old, text: model.strings[index] }, text: `text:${number} ${index}: ${escapeTextLine(model.strings[index])}` };
  },
});

defineCommand({
  name: 'text add',
  group: TEXT,
  summary: 'Add strings to a text resource (created if it doesn\'t exist)',
  usage: 'text add TEXT STRING... [--at INDEX] [--raw]',
  args: [{ name: 'TEXT', description: 'Text resource' }, { name: 'STRING', description: 'Strings to add' }],
  options: { at: { type: 'number', description: 'Insert at this index (default: append)' }, ...RAW_OPTION },
  game: 'write',
  examples: ['text add 100 "A new line."', 'text add 100 first second --at 0 --json'],
  async run({ game, args, opts }) {
    if (args.length < 2) throw new UsageError('Usage: text add TEXT STRING...');
    const number = resolveNumber(game, ResourceType.Text, args[0], { mustExist: false });
    const created = !game.has(ResourceType.Text, number);
    const model = created ? createText() : loadText(game, number);
    delete model.trailing;
    const strings = args.slice(1).map((s) => cliText(s, opts.raw));
    const at = opts.at ?? model.strings.length;
    if (!Number.isInteger(at) || at < 0 || at > model.strings.length) throw new UsageError(`--at must be from 0 to ${model.strings.length}`);
    model.strings.splice(at, 0, ...strings);
    game.put(ResourceType.Text, number, writeText(model, game.version));
    const indices = strings.map((_, i) => at + i);
    return { data: { resource: `text:${number}`, created, indices, count: model.strings.length }, text: `${created ? 'Created' : 'Updated'} text:${number}: added ${plural(strings.length, 'string')} at ${indices.join(', ')}.` };
  },
});

defineCommand({
  name: 'text delete',
  group: TEXT,
  summary: 'Delete strings from a text resource (later strings move up)',
  usage: 'text delete TEXT INDEX...',
  args: [{ name: 'TEXT', description: 'Text resource' }, { name: 'INDEX', description: 'String indices' }],
  game: 'write',
  examples: ['text delete 100 3', 'text delete 100 0 1 2'],
  async run({ game, args }) {
    if (args.length < 2) throw new UsageError('Usage: text delete TEXT INDEX...');
    const number = resolveNumber(game, ResourceType.Text, args[0]);
    const model = loadText(game, number);
    const indices = [...new Set(args.slice(1).map((a) => textIndex(model, a, number)))].sort((a, b) => b - a);
    const removed = indices.map((i) => ({ index: i, text: model.strings[i] }));
    for (const i of indices) model.strings.splice(i, 1);
    game.put(ResourceType.Text, number, writeText(model, game.version));
    return { data: { resource: `text:${number}`, removed, count: model.strings.length }, text: `text:${number}: deleted ${plural(removed.length, 'string')}; ${model.strings.length} left.` };
  },
});

// ---- message -------------------------------------------------------------------------------------

const FIELD_OPTIONS = {
  noun: { type: 'string', description: 'Noun: number or name from msg/N.shm (N_ROOM or ROOM)' },
  verb: { type: 'string', description: 'Verb: number or name from src/Verbs.sh' },
  case: { type: 'string', description: 'Case (condition): number or name from msg/N.shm (default 0)' },
  seq: { type: 'number', description: 'Sequence number (default 1)' },
};

function loadMessageResource(game, number) {
  const bytes = game.getData(ResourceType.Message, number);
  return readMessage(bytes, game.version);
}

function describeEntry(entry, index, sources) {
  const name = (field) => (entry[field] ? valueToName(sources[field], entry[field]) : '') || null;
  return {
    index,
    noun: entry.noun,
    nounName: name('noun'),
    verb: entry.verb,
    verbName: name('verb'),
    case: entry.condition,
    caseName: name('condition'),
    seq: entry.sequence,
    talker: entry.talker,
    talkerName: name('talker'),
    text: entry.text,
    ...(entry.refNoun || entry.refVerb || entry.refCondition || entry.refSequence ? { ref: [entry.refNoun, entry.refVerb, entry.refCondition, entry.refSequence] } : {}),
  };
}

function entryLine(e) {
  const show = (value, name) => (name ? `${name}(${value})` : String(value));
  return `#${e.index}  noun ${show(e.noun, e.nounName)}  verb ${show(e.verb, e.verbName)}  case ${show(e.case, e.caseName)}  seq ${e.seq}  talker ${show(e.talker, e.talkerName)}: ${escapeTextLine(e.text)}`;
}

function resolveField(sources, field, value) {
  try {
    return resolveMessageValue(sources, field, value);
  } catch (e) {
    throw new UsageError(e.message);
  }
}

/** The entry an edit command means: --index, or the noun / verb / case / seq tuple. */
function findEntry(model, sources, opts, number) {
  if (opts.index !== undefined) {
    if (!Number.isInteger(opts.index) || opts.index < 0 || opts.index >= model.entries.length) throw new CliError(`message:${number} has ${plural(model.entries.length, 'entry', 'entries')}; there is no index ${opts.index}`, { code: 'not-found' });
    return opts.index;
  }
  if (opts.noun === undefined || opts.verb === undefined) throw new UsageError('Say which message: --index I, or --noun and --verb (plus --case / --seq when needed)');
  const noun = resolveField(sources, 'noun', opts.noun);
  const verb = resolveField(sources, 'verb', opts.verb);
  const condition = opts.case === undefined ? 0 : resolveField(sources, 'condition', opts.case);
  const sequence = opts.seq ?? 1;
  const props = getMessageProperties(model.version);
  const index = model.entries.findIndex((e) => e.noun === noun && e.verb === verb
    && (!props.condition || e.condition === condition) && (!props.sequence || e.sequence === sequence));
  if (index < 0) throw new CliError(`message:${number} has no entry for noun ${noun}, verb ${verb}, case ${condition}, seq ${sequence}. See "message list ${number}".`, { code: 'not-found' });
  return index;
}

function saveMessage(game, number, model) {
  const { errors, warnings } = validateMessage(model);
  if (errors.length) throw new CliError(`message:${number}: ${errors[0].message}`, { code: 'invalid' });
  game.put(ResourceType.Message, number, writeMessage(model, game.version));
  return warnings.map((w) => w.message);
}

function parseRef(sources, text) {
  const parts = String(text).split(',').map((s) => s.trim());
  if (parts.length !== 4) throw new UsageError('--ref takes NOUN,VERB,CASE,SEQ (names or numbers), or 0,0,0,0 for none');
  return [resolveField(sources, 'noun', parts[0]), resolveField(sources, 'verb', parts[1]), resolveField(sources, 'condition', parts[2]), resolveField(null, 'sequence', parts[3])];
}

defineCommand({
  name: 'message list',
  group: TEXT,
  summary: 'List the entries of a message resource with noun / verb / case / talker names',
  usage: 'message list MESSAGE [--noun X] [--verb X] [--case X] [--talker X]',
  args: [{ name: 'MESSAGE', description: 'Message resource: 100, message:100 or a name' }],
  options: {
    noun: FIELD_OPTIONS.noun, verb: FIELD_OPTIONS.verb, case: FIELD_OPTIONS.case,
    talker: { type: 'string', description: 'Only this talker (number or name from src/Talkers.sh)' },
    defines: { type: 'boolean', description: 'Also list the noun, case, verb and talker names that are defined' },
  },
  game: 'read',
  examples: ['message list 100', 'message list 100 --noun ROOM --json', 'message list 0 --defines'],
  async run({ game, args, opts }) {
    const number = resolveNumber(game, ResourceType.Message, args[0]);
    const model = loadMessageResource(game, number);
    const sources = messageNameSources(game, number);
    const filter = {};
    if (opts.noun !== undefined) filter.noun = resolveField(sources, 'noun', opts.noun);
    if (opts.verb !== undefined) filter.verb = resolveField(sources, 'verb', opts.verb);
    if (opts.case !== undefined) filter.condition = resolveField(sources, 'condition', opts.case);
    if (opts.talker !== undefined) filter.talker = resolveField(sources, 'talker', opts.talker);
    const entries = model.entries.map((e, i) => [e, i]).filter(([e]) => Object.entries(filter).every(([k, v]) => e[k] === v)).map(([e, i]) => describeEntry(e, i, sources));
    const data = { resource: `message:${number}`, version: model.version, entries };
    const lines = entries.length ? entries.map(entryLine) : ['No messages match.'];
    if (opts.defines) {
      const list = (s) => s.defines.map((d) => ({ name: d.name, value: d.value }));
      data.defines = { nouns: list(sources.noun), cases: list(sources.condition), verbs: list(sources.verb), talkers: list(sources.talker) };
      for (const [label, defs] of Object.entries(data.defines)) lines.push(`${label}: ${defs.map((d) => `${d.name}=${d.value}`).join(' ') || '(none)'}`);
    }
    return { data, text: lines.join('\n') };
  },
});

defineCommand({
  name: 'message add',
  group: TEXT,
  summary: 'Add a message (the resource is created if it doesn\'t exist)',
  usage: 'message add MESSAGE --noun X --verb X [--case X] [--seq N] [--talker X] --text TEXT',
  description: 'Without --seq the message becomes the next one in its noun / verb / case sequence (1 for a new one). The talker defaults to 99 (the narrator). Text escapes (\\n …) are interpreted unless --raw.',
  args: [{ name: 'MESSAGE', description: 'Message resource' }],
  options: {
    ...FIELD_OPTIONS,
    talker: { type: 'string', description: 'Talker: number or name from src/Talkers.sh (default 99)' },
    text: { type: 'string', description: 'The message text' },
    ref: { type: 'string', description: 'Show another message instead: NOUN,VERB,CASE,SEQ (message format 4 only)' },
    ...RAW_OPTION,
  },
  game: 'write',
  examples: ['message add 100 --noun ROOM --verb LOOK --text "A sunny garden."', 'message add 100 --noun 2 --verb 4 --talker NARRATOR --text "Hi." --json'],
  async run({ game, args, opts }) {
    if (!game.version.SupportsMessages) throw new CliError('This game has no message resources (it uses text resources: see "text add")', { code: 'unsupported' });
    const number = resolveNumber(game, ResourceType.Message, args[0], { mustExist: false });
    if (opts.noun === undefined || opts.verb === undefined || opts.text === undefined) throw new UsageError('message add needs --noun, --verb and --text');
    const created = !game.has(ResourceType.Message, number);
    const model = created ? createMessage(gameMessageVersion(game)) : loadMessageResource(game, number);
    const sources = messageNameSources(game, number);
    const noun = resolveField(sources, 'noun', opts.noun);
    const verb = resolveField(sources, 'verb', opts.verb);
    const condition = opts.case === undefined ? 0 : resolveField(sources, 'condition', opts.case);
    const same = model.entries.filter((e) => e.noun === noun && e.verb === verb && e.condition === condition);
    const sequence = opts.seq ?? (same.length ? Math.max(...same.map((e) => e.sequence)) + 1 : 1);
    const talker = opts.talker === undefined ? DEFAULT_TALKER : resolveField(sources, 'talker', opts.talker);
    const entry = createMessageEntry({ noun, verb, condition, sequence, talker, text: cliText(opts.text, opts.raw) });
    if (opts.ref !== undefined) [entry.refNoun, entry.refVerb, entry.refCondition, entry.refSequence] = parseRef(sources, opts.ref);
    // After the last entry of its sequence, else at the end.
    const lastIndex = model.entries.findLastIndex((e) => e.noun === noun && e.verb === verb && e.condition === condition);
    const at = lastIndex >= 0 ? lastIndex + 1 : model.entries.length;
    model.entries.splice(at, 0, entry);
    const warnings = saveMessage(game, number, model);
    const described = describeEntry(entry, at, sources);
    return { data: { resource: `message:${number}`, created, entry: described, warnings }, text: [`${created ? 'Created' : 'Updated'} message:${number}:`, entryLine(described), ...warnings.map((w) => `warning: ${w}`)].join('\n') };
  },
});

defineCommand({
  name: 'message set',
  group: TEXT,
  summary: 'Change a message\'s text, talker, reference or noun / verb / case / sequence',
  usage: 'message set MESSAGE (--index I | --noun X --verb X [--case X] [--seq N]) [--text T] [--talker X] [--to-noun X] [--to-verb X] [--to-case X] [--to-seq N] [--ref N,V,C,S]',
  args: [{ name: 'MESSAGE', description: 'Message resource' }],
  options: {
    index: { type: 'number', description: 'The entry by its position (see "message list")' },
    ...FIELD_OPTIONS,
    text: { type: 'string', description: 'New text' },
    talker: { type: 'string', description: 'New talker (number or name)' },
    'to-noun': { type: 'string', description: 'New noun' },
    'to-verb': { type: 'string', description: 'New verb' },
    'to-case': { type: 'string', description: 'New case' },
    'to-seq': { type: 'number', description: 'New sequence number' },
    ref: { type: 'string', description: 'Reference: NOUN,VERB,CASE,SEQ (0,0,0,0 for none; message format 4 only)' },
    ...RAW_OPTION,
  },
  game: 'write',
  examples: ['message set 100 --noun ROOM --verb LOOK --text "A rainy garden."', 'message set 100 --index 3 --talker 5 --json'],
  async run({ game, args, opts }) {
    const number = resolveNumber(game, ResourceType.Message, args[0]);
    const model = loadMessageResource(game, number);
    const sources = messageNameSources(game, number);
    const index = findEntry(model, sources, opts, number);
    const entry = model.entries[index];
    const before = describeEntry(entry, index, sources);
    let changes = 0;
    const set = (field, value) => { if (value !== undefined) { entry[field] = value; changes++; } };
    set('text', cliText(opts.text, opts.raw));
    set('talker', opts.talker === undefined ? undefined : resolveField(sources, 'talker', opts.talker));
    set('noun', opts.toNoun === undefined ? undefined : resolveField(sources, 'noun', opts.toNoun));
    set('verb', opts.toVerb === undefined ? undefined : resolveField(sources, 'verb', opts.toVerb));
    set('condition', opts.toCase === undefined ? undefined : resolveField(sources, 'condition', opts.toCase));
    set('sequence', opts.toSeq);
    if (opts.ref !== undefined) {
      [entry.refNoun, entry.refVerb, entry.refCondition, entry.refSequence] = parseRef(sources, opts.ref);
      changes++;
    }
    if (!changes) throw new UsageError('Nothing to change: give --text, --talker, --to-noun, --to-verb, --to-case, --to-seq or --ref');
    const warnings = saveMessage(game, number, model);
    const after = describeEntry(entry, index, sources);
    return { data: { resource: `message:${number}`, before, entry: after, warnings }, text: [entryLine(after), ...warnings.map((w) => `warning: ${w}`)].join('\n') };
  },
});

defineCommand({
  name: 'message delete',
  group: TEXT,
  summary: 'Delete a message',
  usage: 'message delete MESSAGE (--index I | --noun X --verb X [--case X] [--seq N])',
  args: [{ name: 'MESSAGE', description: 'Message resource' }],
  options: { index: { type: 'number', description: 'The entry by its position (see "message list")' }, ...FIELD_OPTIONS },
  game: 'write',
  examples: ['message delete 100 --noun ROOM --verb LOOK', 'message delete 100 --index 4'],
  async run({ game, args, opts }) {
    const number = resolveNumber(game, ResourceType.Message, args[0]);
    const model = loadMessageResource(game, number);
    const sources = messageNameSources(game, number);
    const index = findEntry(model, sources, opts, number);
    const removed = describeEntry(model.entries[index], index, sources);
    model.entries.splice(index, 1);
    const warnings = saveMessage(game, number, model);
    return { data: { resource: `message:${number}`, removed, count: model.entries.length, warnings }, text: `Deleted from message:${number}: ${entryLine(removed)}` };
  },
});

defineCommand({
  name: 'message define',
  group: TEXT,
  summary: 'Add a noun or case name (msg/N.shm), or a verb (Verbs.sh) or talker (Talkers.sh) name',
  usage: 'message define MESSAGE (--noun NAME | --case NAME | --verb NAME | --talker NAME) [--value N]',
  description: 'Names get their prefix (N_, C_, V_) when it is missing. The value defaults to the first free one (1 - 255). Scripts include these headers, so the names can be used in code.',
  args: [{ name: 'MESSAGE', description: 'Message resource whose nouns / cases to extend (verbs and talkers are game wide)' }],
  options: {
    noun: { type: 'string', description: 'New noun name' },
    case: { type: 'string', description: 'New case name' },
    verb: { type: 'string', description: 'New verb name' },
    talker: { type: 'string', description: 'New talker name' },
    value: { type: 'number', description: 'Its number (default: the first free one)' },
  },
  game: 'write',
  examples: ['message define 100 --noun TREE', 'message define 100 --talker GARDENER --value 7 --json'],
  async run({ game, args, opts }) {
    const number = resolveNumber(game, ResourceType.Message, args[0], { mustExist: false });
    const given = ['noun', 'case', 'verb', 'talker'].filter((k) => opts[k] !== undefined);
    if (given.length !== 1) throw new UsageError('Give exactly one of --noun, --case, --verb or --talker');
    const which = given[0];
    const all = loadMessageSources(game, number);
    const source = { noun: all.nouns, case: all.cases, verb: all.verbs, talker: all.talkers }[which];
    const name = applyMandatoryPrefix(source, opts[which].trim());
    if (!isValidDefineName(name)) throw new UsageError('A name must begin with a letter, followed by letters, digits or _');
    if (indexOfDefineName(source, name) >= 0) throw new CliError(`${name} is already defined`, { code: 'exists' });
    const value = opts.value ?? nextFreeDefineValue(source);
    if (!Number.isInteger(value) || value < 1 || value > 255) throw new UsageError(value === -1 ? 'All values 1 - 255 are in use' : 'The value must be from 1 to 255');
    if (indexOfDefineValue(source, value) >= 0) throw new CliError(`${value} is already used by ${valueToName(source, value)}`, { code: 'exists' });
    addDefine(source, name, value);
    let path;
    if (which === 'noun' || which === 'case') {
      saveNounsAndCases(game, number, all.nounsAndCases);
      path = `msg/${number}.shm`;
    } else if (which === 'verb') {
      saveVerbs(game, all.verbsHeader);
      path = 'src/Verbs.sh';
    } else {
      saveTalkers(game, all.talkersHeader);
      path = 'src/Talkers.sh';
    }
    return { data: { name, value, file: path }, text: `(define ${name} ${value}) added to ${path}.` };
  },
});

// ---- vocab ---------------------------------------------------------------------------------------

function loadParserVocab(game) {
  if (!game.version.HasSaidVocab) throw new CliError('This game has no parser vocabulary (it isn\'t a text parser game)', { code: 'unsupported' });
  const number = game.version.MainVocabResource;
  const bytes = game.getData(ResourceType.Vocab, number);
  if (!bytes) throw new CliError(`The parser vocabulary (vocab ${number}) is missing`, { code: 'not-found' });
  return { number, model: readVocab000(bytes, game.version) };
}

function saveVocab(game, number, model) {
  game.put(ResourceType.Vocab, number, writeVocab000(model, game.version));
}

function describeGroup(model, group) {
  return { group, classes: vocabClassText(getGroupClass(model, group) ?? 0), words: getGroupWords(model, group) };
}

const groupLine = (g) => `${String(g.group).padStart(4)}  ${g.classes.padEnd(20)}  ${g.words.join(' | ')}`;

function parseClasses(text) {
  const mask = parseWordClassString(text);
  if (mask === null) throw new UsageError(`Unknown word class in "${text}". Classes: ${wordClassInfo.map((c) => c.name).join(', ')} (join several with |)`);
  return mask;
}

/** A group given as a word of it or as a number. */
function groupOf(model, arg) {
  if (/^\d+$/.test(arg)) {
    const group = Number(arg);
    if (getGroupClass(model, group) === undefined) throw new CliError(`There is no word group ${group}`, { code: 'not-found' });
    return group;
  }
  const group = lookupWord(model, arg.toLowerCase());
  if (group === undefined) throw new CliError(`"${arg}" is not in the vocabulary`, { code: 'not-found' });
  return group;
}

function editResult(game, number, model, results, verb) {
  const failed = results.filter((r) => !r.result.ok);
  if (results.some((r) => r.result.ok)) saveVocab(game, number, model);
  const lines = results.map((r) => (r.result.ok ? `${verb} ${r.label}${r.result.group !== undefined && getGroupClass(model, r.result.group) !== undefined ? `: ${groupLine(describeGroup(model, r.result.group)).trim()}` : ''}` : `error: ${r.result.error}`));
  return {
    ok: failed.length === 0,
    data: { resource: `vocab:${number}`, results: results.map((r) => ({ word: r.label, ok: r.result.ok, error: r.result.error, group: r.result.group, ...(r.result.group !== undefined && getGroupClass(model, r.result.group) !== undefined ? describeGroup(model, r.result.group) : {}) })) },
    text: lines.join('\n'),
  };
}

defineCommand({
  name: 'vocab list',
  group: TEXT,
  summary: 'List the word groups of the parser vocabulary',
  usage: 'vocab list [--class CLASS] [--match TEXT]',
  options: {
    class: { type: 'string', description: 'Only groups with this class (e.g. Noun, "Imperative Verb")' },
    match: { type: 'string', description: 'Only groups with a word containing this' },
  },
  game: 'read',
  examples: ['vocab list --class Noun', 'vocab list --match door --json'],
  async run({ game, opts }) {
    const { number, model } = loadParserVocab(game);
    let groups = listGroups(buildVocabIndex(model));
    if (opts.class !== undefined) {
      const mask = parseClasses(opts.class);
      groups = groups.filter((g) => (mask ? (g.classMask & mask) === mask : g.classMask === 0));
    }
    if (opts.match) groups = groups.filter((g) => g.words.some((w) => w.includes(opts.match.toLowerCase())));
    const rows = groups.map((g) => ({ group: g.group, classes: vocabClassText(g.classMask), words: g.words }));
    return { data: { resource: `vocab:${number}`, groups: rows }, text: rows.map(groupLine).join('\n') || 'No word groups match.' };
  },
});

defineCommand({
  name: 'vocab lookup',
  group: TEXT,
  summary: 'Look up words (or group numbers) in the parser vocabulary: group, class and synonyms',
  usage: 'vocab lookup WORD|GROUP...',
  description: 'Exit code 1 when a word isn\'t in the vocabulary.',
  args: [{ name: 'WORD', description: 'Words, or word group numbers' }],
  game: 'read',
  examples: ['vocab lookup look tree', 'vocab lookup 12 --json'],
  async run({ game, args }) {
    if (!args.length) throw new UsageError('Give the words to look up');
    const { number, model } = loadParserVocab(game);
    const results = args.map((arg) => {
      const group = /^\d+$/.test(arg) ? (getGroupClass(model, Number(arg)) === undefined ? undefined : Number(arg)) : lookupWord(model, arg.toLowerCase());
      return group === undefined ? { query: arg, found: false } : { query: arg, found: true, ...describeGroup(model, group) };
    });
    return {
      ok: results.every((r) => r.found),
      data: { resource: `vocab:${number}`, results },
      text: results.map((r) => (r.found ? `${r.query}: ${groupLine(r).trim()}` : `${r.query}: not in the vocabulary`)).join('\n'),
    };
  },
});

defineCommand({
  name: 'vocab add',
  group: TEXT,
  summary: 'Add words: as a new word group (synonyms of each other), or to an existing group',
  usage: 'vocab add WORD... [--class CLASS] [--group N|WORD]',
  description: 'Without --group the words form one new group with the given class (default Unknown). With --group they join that group (and take its class). Words may only use letters and digits.',
  args: [{ name: 'WORD', description: 'Words to add' }],
  options: {
    class: { type: 'string', description: 'Class of a new group, e.g. Noun or "Imperative Verb" or "Noun|Qualifying Adjective"' },
    group: { type: 'string', description: 'Add to this group (a number, or a word in it)' },
  },
  game: 'write',
  examples: ['vocab add bench seat --class Noun', 'vocab add stool --group bench'],
  async run({ game, args, opts }) {
    if (!args.length) throw new UsageError('Give the words to add');
    const { number, model } = loadParserVocab(game);
    if (opts.group !== undefined) {
      if (opts.class !== undefined) throw new UsageError('Words added to a group take its class; change it with "vocab class"');
      const group = groupOf(model, opts.group);
      return editResult(game, number, model, args.map((w) => ({ label: w, result: addWordToGroup(model, w, group) })), 'Added');
    }
    const result = addWordGroup(model, args, opts.class === undefined ? 0 : parseClasses(opts.class));
    if (result.ok) saveVocab(game, number, model);
    const group = result.group !== undefined ? describeGroup(model, result.group) : null;
    return {
      ok: result.ok && !result.errors.length,
      data: { resource: `vocab:${number}`, added: result.added, errors: result.errors, ...(group ?? {}) },
      text: [result.ok ? `Added ${result.added.join(', ')}: ${groupLine(group).trim()}` : null, ...result.errors.map((e) => `error: ${e.replace(/\n/g, ' ')}`)].filter(Boolean).join('\n'),
    };
  },
});

defineCommand({
  name: 'vocab remove',
  group: TEXT,
  summary: 'Remove words (or, with --group, a whole word group) from the parser vocabulary',
  usage: 'vocab remove WORD... | vocab remove --group N|WORD',
  args: [{ name: 'WORD', description: 'Words to remove' }],
  options: { group: { type: 'string', description: 'Remove every word of this group' } },
  game: 'write',
  examples: ['vocab remove stool', 'vocab remove --group 123'],
  async run({ game, args, opts }) {
    const { number, model } = loadParserVocab(game);
    if (opts.group !== undefined) {
      const group = groupOf(model, opts.group);
      const result = removeGroup(model, group);
      saveVocab(game, number, model);
      return { data: { resource: `vocab:${number}`, group, removed: result.removed }, text: `Removed group ${group}: ${result.removed.join(' | ')}` };
    }
    if (!args.length) throw new UsageError('Give the words to remove (or --group)');
    return editResult(game, number, model, args.map((w) => ({ label: w, result: removeWord(model, w) })), 'Removed');
  },
});

defineCommand({
  name: 'vocab synonym',
  group: TEXT,
  summary: 'Add words as synonyms of an existing word (to its group)',
  usage: 'vocab synonym WORD... --of WORD',
  args: [{ name: 'WORD', description: 'New words' }],
  options: { of: { type: 'string', description: 'The existing word' } },
  game: 'write',
  examples: ['vocab synonym boulder stone --of rock'],
  async run({ game, args, opts }) {
    if (!args.length || opts.of === undefined) throw new UsageError('Usage: vocab synonym WORD... --of EXISTING');
    const { number, model } = loadParserVocab(game);
    return editResult(game, number, model, args.map((w) => ({ label: w, result: addSynonym(model, w, opts.of) })), 'Added');
  },
});

defineCommand({
  name: 'vocab rename',
  group: TEXT,
  summary: 'Rename a word (keeping its group and class)',
  usage: 'vocab rename OLD NEW',
  args: [{ name: 'OLD', description: 'Existing word' }, { name: 'NEW', description: 'New spelling' }],
  game: 'write',
  examples: ['vocab rename colour color'],
  async run({ game, args }) {
    if (args.length !== 2) throw new UsageError('Usage: vocab rename OLD NEW');
    const { number, model } = loadParserVocab(game);
    return editResult(game, number, model, [{ label: `${args[0]} → ${args[1]}`, result: renameWord(model, args[0], args[1]) }], 'Renamed');
  },
});

defineCommand({
  name: 'vocab class',
  group: TEXT,
  summary: 'Set the class of a word group',
  usage: 'vocab class WORD|GROUP CLASS...',
  description: `Classes: ${wordClassInfo.map((c) => c.name).join(', ')}. Several may be given (as separate arguments or joined with |); "Unknown" clears them.`,
  args: [{ name: 'WORD', description: 'A word of the group, or its number' }, { name: 'CLASS', description: 'The new class(es)' }],
  game: 'write',
  examples: ['vocab class bench Noun', 'vocab class open "Imperative Verb" Noun'],
  async run({ game, args }) {
    if (args.length < 2) throw new UsageError('Usage: vocab class WORD|GROUP CLASS...');
    const { number, model } = loadParserVocab(game);
    const group = groupOf(model, args[0]);
    const mask = parseClasses(args.slice(1).join('|'));
    setGroupClass(model, group, mask);
    saveVocab(game, number, model);
    const g = describeGroup(model, group);
    return { data: { resource: `vocab:${number}`, ...g }, text: groupLine(g).trim() };
  },
});

// ---- said ----------------------------------------------------------------------------------------

defineCommand({
  name: 'said check',
  group: TEXT,
  summary: 'Check said specs against the parser vocabulary (or every said in the sources with --all)',
  usage: 'said check SPEC... | said check --all',
  description: `Checks that every word of a said spec ("look/tree", "open,unlock/door<with/key") is in the vocabulary and
shows how it is encoded. --all runs "Validate all saids" over the script sources: unknown words, saids that a
synonyms block makes unmatchable, redundant synonyms, unused word groups. Exit code 1 when there are errors.`,
  args: [{ name: 'SPEC', description: 'Said specs (quote them)' }],
  options: { all: { type: 'boolean', description: 'Validate the saids of every script source' } },
  game: 'read',
  examples: ['said check "look/tree" "get/key"', 'said check --all --json'],
  async run({ game, args, opts }) {
    const { number, model } = loadParserVocab(game);
    const index = buildVocabIndex(model);
    if (opts.all) {
      const { scripts, parseErrors } = collectSourceSaids(game, listScriptSources(game));
      const { results } = validateSaids(scripts, index);
      const byNumber = new Map(scripts.map((s) => [s.number, s.path]));
      const items = results.map((r) => ({ ...r, ...(r.script !== undefined ? { file: byNumber.get(r.script) } : {}) }));
      const errors = items.filter((r) => r.type === 'error').length + parseErrors.length;
      const text = [
        ...parseErrors.map((e) => `${e.file}(${e.line},${e.col}): ${e.message}`),
        ...items.map((r) => `${r.file && r.line ? `${r.file}(${r.line},${r.column ?? 1}): ` : ''}${r.type}: ${r.message}`),
        `${plural(scripts.reduce((n, s) => n + s.saids.length, 0), 'said')} in ${plural(scripts.length, 'script')}: ${plural(errors, 'error')}.`,
      ].join('\n');
      return { ok: errors === 0, data: { resource: `vocab:${number}`, results: items, parseErrors }, text };
    }
    if (!args.length) throw new UsageError('Give said specs to check (e.g. said check "look/tree"), or --all');
    const results = args.map((spec) => {
      const r = validateSaid(spec, index);
      return {
        spec: r.spec, ok: r.ok, errors: r.errors.map((e) => e.message),
        words: r.words.map((w) => ({ word: w.word, group: w.group ?? null })),
        bytes: [...r.bytes],
      };
    });
    const text = results.map((r) => (r.ok
      ? `ok: '${r.spec}'  ${r.words.map((w) => `${w.word}=${w.group}`).join(' ')}`
      : `error: '${r.spec}': ${r.errors.join('; ')}`)).join('\n');
    return { ok: results.every((r) => r.ok), data: { resource: `vocab:${number}`, results }, text };
  },
});

