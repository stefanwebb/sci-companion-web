// Project / game management commands: create a game from a template, create / delete / rename / renumber /
// duplicate resources, rebuild the packages, game properties and game.ini, and zip / unzip game folders.
// The rules live in src/lib/project/ (shared with the app).

import { readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { defineCommand, commands, globalOptions, parseArgs } from '../registry.js';
import { selectResources, parseSingle, parseType } from '../selectors.js';
import { writeFileAtomic, writeOutput, readInput } from '../game-io.js';
import { readTemplate, TEMPLATES } from '../assets.js';
import { CliError, UsageError } from '../errors.js';
import { Game } from '../../src/lib/core/game.js';
import { ResourceType, resourceInfo } from '../../src/lib/core/resource-types.js';
import { describeVersion } from '../../src/lib/core/version.js';
import { createGameFromTemplate } from '../../src/lib/project/new-game.js';
import { BLANK_RESOURCE_TYPES, canCreateBlank, createBlankResource, suggestNewNumber } from '../../src/lib/project/blank-resources.js';
import { deleteResource, duplicateResource, renumberResource, renameResource, checkNewNumber } from '../../src/lib/project/resource-ops.js';
import { unzipGame, zipGame, gameZipFileName } from '../../src/lib/project/game-zip.js';

const id = (type, number) => `${resourceInfo[type].id}:${number}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Files in a folder (ignoring OS clutter); [] when it doesn't exist. */
async function folderEntries(dir) {
  if (!existsSync(dir)) return [];
  if (!(await stat(dir)).isDirectory()) throw new CliError(`${dir} is a file, not a folder`, { code: 'exists' });
  return (await readdir(dir)).filter((n) => !/^(\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(n));
}

async function requireEmptyTarget(dir, force) {
  const entries = await folderEntries(dir);
  if (entries.length && !force) {
    throw new CliError(`${dir} is not empty (${entries.slice(0, 5).join(', ')}${entries.length > 5 ? ', …' : ''}). Choose an empty or new folder, or add --force to write into it anyway.`, { code: 'exists' });
  }
  return entries.length;
}

async function writeFolder(dir, files) {
  const paths = [...files.keys()].sort();
  for (const path of paths) await writeFileAtomic(join(dir, ...path.split('/')), files.get(path));
  return paths;
}

function parseNumber(text, what = 'number') {
  if (text === undefined || text === null || !/^\d+$/.test(String(text))) throw new UsageError(`The ${what} must be a whole number${text !== undefined ? `, not "${text}"` : ''}`);
  return Number(text);
}

function existingOne(game, selector) {
  if (!selector) throw new UsageError('Say which resource, e.g. view:12');
  const ref = parseSingle(game, selector);
  if (!game.has(ref.type, ref.number)) throw new CliError(`${id(ref.type, ref.number)} doesn't exist`, { code: 'not-found' });
  return ref;
}

const scriptNote = (type, number, to) => (type === ResourceType.Script
  ? `Note: the script's source still declares (script# ${number}); change it to ${to} before compiling it again.`
  : null);

// ---- new-game ------------------------------------------------------------------------------------

defineCommand({
  name: 'new-game',
  group: 'Project',
  summary: 'Create a new game folder from a template (as the app\'s "New game")',
  usage: 'new-game DIR [--template sci0|sci11] [--name NAME] [--studio-syntax] [--force]',
  description: `Templates: ${Object.entries(TEMPLATES).map(([k, t]) => `${k} (${t.title}: ${t.description})`).join('; ')}
The template's scripts are converted to Sierra script syntax (as SCICompanion and the app do for new games) unless
--studio-syntax is given. DIR must be empty or not exist yet, unless --force (files with the same names are then
overwritten; other files are left alone).`,
  args: [{ name: 'DIR', description: 'Folder for the new game' }],
  options: {
    template: { type: 'string', alias: 't', description: 'Template game', choices: Object.keys(TEMPLATES), default: 'sci11' },
    name: { type: 'string', description: 'Game name (default: the folder name)' },
    'studio-syntax': { type: 'boolean', description: 'Keep the template\'s SCI Studio script syntax' },
    force: { type: 'boolean', description: 'Write into a non-empty folder' },
  },
  game: 'none',
  examples: ['new-game mygame --template sci11 --name "My Game"', 'new-game quest0 -t sci0 --studio-syntax'],
  async run({ args, opts, log }) {
    if (!args[0]) throw new UsageError('Give the folder for the new game');
    const dir = resolve(args[0]);
    await requireEmptyTarget(dir, opts.force);
    const name = (opts.name ?? basename(dir)).trim() || 'New Game';
    const { game, conversion, conversionError } = await createGameFromTemplate(await readTemplate(opts.template), { name, sierraSyntax: !opts.studioSyntax });
    if (conversionError) log(`warning: the template's scripts could not be converted to Sierra syntax: ${conversionError.message}`);
    for (const e of conversion?.errors ?? []) log(`warning: syntax conversion: ${e.file ?? ''} ${e.message ?? e}`);
    const written = opts.dryRun ? [...game.files.keys()].sort() : await writeFolder(dir, game.files);
    const data = {
      dir,
      template: opts.template,
      name: game.name,
      version: describeVersion(game.version),
      syntax: conversion ? 'sierra' : 'studio',
      converted: conversion?.converted.length ?? 0,
      conversionErrors: (conversion?.errors ?? []).map((e) => ({ file: e.file, line: e.line, message: e.message })),
      files: written.length,
      ...(opts.dryRun ? { dryRun: true } : {}),
    };
    return {
      data,
      text: `${opts.dryRun ? 'Would create' : 'Created'} "${data.name}" (${data.version}) in ${dir}: ${plural(data.files, 'file')}, scripts in ${conversion ? `Sierra syntax (${data.converted} converted)` : 'SCI Studio syntax'}.${opts.dryRun ? '' : `\nWork on it with -g ${args[0]} (or: export SCI_GAME=${dir}).`}`,
    };
  },
});

// ---- new -----------------------------------------------------------------------------------------

defineCommand({
  name: 'new',
  group: 'Project',
  summary: 'Create a blank resource (view, pic, font, cursor, sound, palette, text, message)',
  usage: 'new TYPE [--number N] [--name NAME]',
  description: `Creates the same blank resource as "New …" in the app's game explorer. The number defaults to the first
free one. Types: ${BLANK_RESOURCE_TYPES.map((t) => resourceInfo[t].id).join(', ')}. For scripts this runs "new-script"
(which writes the source file) when that command is available.`,
  args: [{ name: 'TYPE', description: 'Resource type' }],
  options: {
    number: { type: 'number', description: 'Resource number (default: the first free one)' },
    name: { type: 'string', description: 'Name to record in game.ini' },
  },
  game: 'write',
  examples: ['new view --name Hero', 'new pic --number 5', 'new message --number 110'],
  async run(ctx) {
    const { game, args, opts } = ctx;
    if (!args[0]) throw new UsageError(`Say what to create: ${BLANK_RESOURCE_TYPES.map((t) => resourceInfo[t].id).join(', ')}`);
    const type = parseType(args[0]);
    if (type === ResourceType.Script) {
      const delegate = commands.get('new-script');
      if (!delegate) throw new CliError('Scripts are created from source: write src/Name.sc, add it to game.ini [Script] and compile it ("compile"), or use the app\'s New script.', { code: 'unsupported' });
      const tokens = [];
      const positional = [];
      if (opts.number !== undefined) tokens.push('--number', String(opts.number));
      if (opts.name !== undefined) {
        if (delegate.options?.name) tokens.push('--name', opts.name);
        else positional.push(opts.name);
      }
      const parsed = parseArgs([...positional, ...tokens], { ...globalOptions, ...delegate.options });
      return delegate.run({ ...ctx, args: parsed.positional, opts: { ...opts, ...parsed.opts } });
    }
    if (!canCreateBlank(type)) throw new CliError(`New ${resourceInfo[type].title.toLowerCase()} resources can't be created from scratch: import one instead (see "import").`, { code: 'unsupported' });
    const number = opts.number ?? suggestNewNumber(game, type);
    const problem = checkNewNumber(game, type, number);
    if (problem) throw new CliError(problem, { code: game.has(type, number) ? 'exists' : 'usage', exitCode: game.has(type, number) ? 1 : 2 });
    const name = opts.name?.trim() || undefined;
    game.put(type, number, createBlankResource(game, type), { name });
    return { data: { created: id(type, number), type: resourceInfo[type].id, number, name: name ?? null }, text: `Created ${id(type, number)}${name ? ` (${name})` : ''}.` };
  },
});

// ---- delete / rename / renumber / duplicate ------------------------------------------------------

defineCommand({
  name: 'delete',
  group: 'Project',
  summary: 'Delete resources from the game (an SCI1.1 script takes its heap with it)',
  usage: 'delete SELECTOR...',
  description: 'Every copy of each selected resource is removed (packaged copies and patch files), with its game.ini name. Use --dry-run to see what would change, --backup to keep the old files.',
  args: [{ name: 'SELECTOR', description: 'Resources: view:3, view:10-20, script:Name, view.003 …' }],
  game: 'write',
  examples: ['delete view:3', 'delete pic:10-20 --backup', 'delete script:5'],
  async run({ game, args }) {
    if (!args.length) throw new UsageError('Say which resources to delete, e.g. "delete view:3"');
    const selected = selectResources(game, args);
    if (!selected.length) throw new CliError('Nothing matches', { code: 'not-found' });
    const deleted = [];
    for (const { type, number } of selected) for (const r of deleteResource(game, type, number)) deleted.push(id(r.type, r.number));
    return { data: { deleted }, text: deleted.length ? `Deleted ${deleted.join(', ')}.` : 'Nothing was deleted.' };
  },
});

defineCommand({
  name: 'rename',
  group: 'Project',
  summary: 'Name a resource (the name is kept in game.ini; "" removes it)',
  usage: 'rename SELECTOR NAME',
  args: [{ name: 'SELECTOR', description: 'The resource' }, { name: 'NAME', description: 'New name, or "" to remove the name' }],
  game: 'write',
  examples: ['rename view:0 Ego', 'rename pic:5 "Forest path"', 'rename view:0 ""'],
  async run({ game, args }) {
    const { type, number } = existingOne(game, args[0]);
    if (args.length < 2) throw new UsageError('Give the new name (or "" to remove it)');
    const name = args.slice(1).join(' ').trim();
    renameResource(game, type, number, name);
    return { data: { resource: id(type, number), name: name || null }, text: name ? `${id(type, number)} is now named "${name}".` : `Removed the name of ${id(type, number)}.` };
  },
});

defineCommand({
  name: 'renumber',
  group: 'Project',
  summary: 'Give a resource another (free) number; an SCI1.1 script\'s heap moves with it',
  usage: 'renumber SELECTOR NUMBER',
  args: [{ name: 'SELECTOR', description: 'The resource' }, { name: 'NUMBER', description: 'Its new number (must be free)' }],
  game: 'write',
  examples: ['renumber view:12 40', 'renumber script:Forest 120'],
  async run({ game, args }) {
    const { type, number } = existingOne(game, args[0]);
    const to = parseNumber(args[1], 'new number');
    const problem = checkNewNumber(game, type, to);
    if (problem) throw new CliError(problem, { code: 'exists' });
    const moved = renumberResource(game, type, number, to);
    const note = scriptNote(type, number, to);
    return {
      data: { moved: moved.map((m) => ({ from: id(m.type, m.from), to: id(m.type, m.to) })), ...(note ? { note } : {}) },
      text: [moved.map((m) => `${id(m.type, m.from)} → ${id(m.type, m.to)}`).join('\n'), note].filter(Boolean).join('\n'),
    };
  },
});

defineCommand({
  name: 'duplicate',
  group: 'Project',
  summary: 'Copy a resource to a free number (named "<name> copy"); an SCI1.1 script\'s heap is copied too',
  usage: 'duplicate SELECTOR [NUMBER]',
  args: [{ name: 'SELECTOR', description: 'The resource' }, { name: 'NUMBER', description: 'Number of the copy (default: the first free one after the original)' }],
  game: 'write',
  examples: ['duplicate view:0 10', 'duplicate pic:5'],
  async run({ game, args }) {
    const { type, number } = existingOne(game, args[0]);
    const to = args[1] !== undefined ? parseNumber(args[1], 'number of the copy') : game.nextFreeNumber(type, number + 1);
    const problem = checkNewNumber(game, type, to);
    if (problem) throw new CliError(problem, { code: 'exists' });
    const created = duplicateResource(game, type, number, to);
    const note = scriptNote(type, number, to);
    return {
      data: { from: id(type, number), created: created.map((c) => id(c.type, c.number)), name: game.getResourceName(type, to), ...(note ? { note } : {}) },
      text: [`Copied ${id(type, number)} to ${created.map((c) => id(c.type, c.number)).join(', ')}.`, note].filter(Boolean).join('\n'),
    };
  },
});

// ---- rebuild ---------------------------------------------------------------------------------------

const packageBytes = (game) => [...game.files.entries()].filter(([p]) => /^resource\.\d{3}$/i.test(p)).reduce((n, [, f]) => n + f.length, 0);

defineCommand({
  name: 'rebuild',
  group: 'Project',
  summary: 'Rewrite the resource packages from scratch, dropping stale copies ("Compact resource packages")',
  usage: 'rebuild [--consolidate]',
  description: 'With --consolidate, also keep one copy of each resource and move everything into the default package (SCICompanion\'s "Rebuild resources").',
  options: {
    consolidate: { type: 'boolean', description: 'Keep one copy of each resource, all in the default package' },
  },
  game: 'write',
  examples: ['rebuild', 'rebuild --consolidate --backup'],
  async run({ game, opts }) {
    const before = packageBytes(game);
    const written = game.rebuild({ consolidate: !!opts.consolidate });
    const after = packageBytes(game);
    return {
      data: { rebuilt: written, consolidated: !!opts.consolidate, before, after },
      text: written ? `Rebuilt the resource packages: ${before} bytes before, ${after} after.` : 'Nothing to rebuild.',
    };
  },
});

// ---- game properties -------------------------------------------------------------------------------

defineCommand({
  name: 'name',
  group: 'Project',
  summary: 'Show or change the game\'s name (game.ini [Game] Name)',
  usage: 'name [NEW_NAME]',
  args: [{ name: 'NEW_NAME', description: 'The new name (omit to show the current one)' }],
  game: 'write',
  examples: ['name', 'name "The Quest for Glory"'],
  async run({ game, args }) {
    if (!args.length) return { data: { name: game.name }, text: game.name };
    const name = args.join(' ').trim();
    if (!name) throw new UsageError('The name can\'t be empty');
    const old = game.name;
    if (name !== old) game.name = name;
    return { data: { name, previous: old }, text: `Game name: ${name}${name === old ? ' (unchanged)' : ` (was ${old})`}` };
  },
});

defineCommand({
  name: 'patch-files',
  group: 'Project',
  summary: 'Show or set whether new resources are saved as patch files instead of into the packages',
  usage: 'patch-files [on|off]',
  description: 'game.ini [Game] SaveToPatchFiles, as in SCICompanion. Existing resources stay where they are.',
  args: [{ name: 'on|off', description: 'Omit to show the current setting' }],
  game: 'write',
  examples: ['patch-files', 'patch-files on'],
  async run({ game, args }) {
    if (args.length) {
      const value = args[0].toLowerCase();
      if (!/^(on|off|true|false|yes|no|1|0)$/.test(value)) throw new UsageError('Say "on" or "off"');
      const on = /^(on|true|yes|1)$/.test(value);
      if (on !== game.savesToPatchFiles) game.savesToPatchFiles = on;
    }
    const on = game.savesToPatchFiles;
    return { data: { patchFiles: on }, text: `New resources are saved ${on ? 'as patch files' : 'into the resource packages'}.` };
  },
});

function saveIni(game) {
  game.writeTextFile(game.findFile('game.ini') ?? 'game.ini', game.ini.toString());
}

defineCommand({
  name: 'ini get',
  group: 'Project',
  summary: 'Read a value from game.ini',
  usage: 'ini get SECTION KEY',
  args: [{ name: 'SECTION', description: 'e.g. Game, Script, View' }, { name: 'KEY', description: 'e.g. Name, n000' }],
  game: 'read',
  examples: ['ini get Game Name', 'ini get Script n000'],
  async run({ game, args }) {
    if (args.length < 2) throw new UsageError('Give the section and the key, e.g. "ini get Game Name"');
    const value = game.ini.get(args[0], args[1], null);
    return { ok: value !== null, data: { section: args[0], key: args[1], value }, text: value ?? `No ${args[1]} in [${args[0]}]` };
  },
});

defineCommand({
  name: 'ini set',
  group: 'Project',
  summary: 'Write a value to game.ini',
  usage: 'ini set SECTION KEY VALUE',
  description: 'Game.ini holds the game name, resource names ([View] n000=Ego …), the script language and SCI Companion settings.',
  args: [{ name: 'SECTION', description: 'e.g. Game' }, { name: 'KEY', description: 'e.g. Name' }, { name: 'VALUE', description: 'The value' }],
  game: 'write',
  examples: ['ini set Game Name "My Game"', 'ini set View n005 Door'],
  async run({ game, args }) {
    if (args.length < 3) throw new UsageError('Give the section, the key and the value, e.g. "ini set Game Name Quest"');
    const [section, key, ...rest] = args;
    const value = rest.join(' ');
    game.ini.set(section, key, value);
    saveIni(game);
    return { data: { section, key, value }, text: `[${section}] ${key}=${value}` };
  },
});

defineCommand({
  name: 'ini delete',
  group: 'Project',
  summary: 'Remove a key from game.ini',
  usage: 'ini delete SECTION KEY',
  args: [{ name: 'SECTION', description: 'e.g. View' }, { name: 'KEY', description: 'e.g. n005' }],
  game: 'write',
  examples: ['ini delete View n005'],
  async run({ game, args }) {
    if (args.length < 2) throw new UsageError('Give the section and the key');
    const existed = game.ini.get(args[0], args[1], null) !== null;
    if (existed) {
      game.ini.delete(args[0], args[1]);
      saveIni(game);
    }
    return { data: { section: args[0], key: args[1], deleted: existed }, text: existed ? `Removed ${args[1]} from [${args[0]}].` : `No ${args[1]} in [${args[0]}].` };
  },
});

defineCommand({
  name: 'ini list',
  group: 'Project',
  summary: 'List game.ini (one section, or all)',
  usage: 'ini list [SECTION]',
  args: [{ name: 'SECTION', description: 'Only this section' }],
  game: 'read',
  examples: ['ini list', 'ini list Game --json'],
  async run({ game, args }) {
    const sections = game.ini.sections
      .filter((s) => s.name !== null && (!args[0] || s.name.toLowerCase() === args[0].toLowerCase()))
      .map((s) => ({ section: s.name, entries: Object.fromEntries(game.ini.entries(s.name)) }));
    if (args[0] && !sections.length) return { ok: false, data: [], text: `game.ini has no [${args[0]}] section.` };
    return {
      data: sections,
      text: sections.map((s) => [`[${s.section}]`, ...Object.entries(s.entries).map(([k, v]) => `${k}=${v}`)].join('\n')).join('\n\n'),
    };
  },
});

// ---- zip / unzip -----------------------------------------------------------------------------------

defineCommand({
  name: 'zip',
  group: 'Project',
  summary: 'Save the whole game folder as a zip file (as the app\'s "Export as zip")',
  usage: 'zip [OUT.zip]',
  args: [{ name: 'OUT', description: 'Zip file to write (default: <game name>.zip in the current folder)' }],
  game: 'read',
  examples: ['zip mygame.zip -g mygame'],
  async run({ game, args }) {
    const out = resolve(args[0] ?? gameZipFileName(game.name));
    const bytes = await zipGame(game.files);
    const path = await writeOutput(dirname(out), basename(out), bytes);
    return { data: { path, files: game.files.size, size: bytes.length }, text: `Wrote ${path}: ${plural(game.files.size, 'file')}, ${bytes.length} bytes.` };
  },
});

defineCommand({
  name: 'unzip',
  group: 'Project',
  summary: 'Unpack a zipped game into a folder (as the app\'s "Open zip")',
  usage: 'unzip GAME.zip DIR [--force]',
  description: `A single folder wrapping everything in the zip is stripped, and OS clutter (__MACOSX, .DS_Store…) is skipped.
The zip must hold an SCI game (a resource.map) unless --force. DIR must be empty or not exist yet, unless --force.`,
  args: [{ name: 'GAME.zip', description: 'The zip file' }, { name: 'DIR', description: 'Folder to unpack into' }],
  options: {
    force: { type: 'boolean', description: 'Unpack into a non-empty folder, or a zip without a game' },
  },
  game: 'none',
  examples: ['unzip kq4.zip games/kq4'],
  async run({ args, opts, log }) {
    if (args.length < 2) throw new UsageError('Give the zip file and the folder to unpack into');
    const files = await unzipGame(await readInput(args[0])).catch((e) => {
      throw new CliError(`Can't read ${args[0]}: ${e.message}`, { code: 'bad-input' });
    });
    let version = null;
    let name = null;
    if (![...files.keys()].some((p) => p.toLowerCase() === 'resource.map')) {
      if (!opts.force) throw new CliError(`${args[0]} has no resource.map at its top level (or in a single top folder): it doesn't look like an SCI game. Add --force to unpack it anyway.`, { code: 'not-a-game' });
      log('warning: no resource.map in the zip');
    } else {
      try {
        const game = new Game(new Map(files));
        version = describeVersion(game.version);
        name = game.name;
      } catch (e) {
        if (!opts.force) throw new CliError(`${args[0]} doesn't hold a game SCI Companion can open: ${e.message}. Add --force to unpack it anyway.`, { code: 'bad-game' });
        log(`warning: ${e.message}`);
      }
    }
    const dir = resolve(args[1]);
    await requireEmptyTarget(dir, opts.force);
    const written = opts.dryRun ? [...files.keys()] : await writeFolder(dir, files);
    return {
      data: { dir, files: written.length, name, version, ...(opts.dryRun ? { dryRun: true } : {}) },
      text: `${opts.dryRun ? 'Would unpack' : 'Unpacked'} ${plural(written.length, 'file')} into ${dir}${version ? ` (${name}, ${version})` : ''}.`,
    };
  },
});
