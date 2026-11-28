// Core commands: inspect a game, and extract / import resources through the converter registry.

import { basename } from 'node:path';
import { defineCommand } from '../registry.js';
import { selectResources, parseType, parseSingle, typeNames, isTypeName } from '../selectors.js';
import { writeOutput, readInput } from '../game-io.js';
import { CliError, UsageError } from '../errors.js';
import { resourceInfo, NUM_RESOURCE_TYPES, parsePatchFileName } from '../../src/lib/core/resource-types.js';
import { describeVersion } from '../../src/lib/core/version.js';
import {
  listExporters, listImporters, getImporter, detectImporter, defaultExportFormat, exportResource, getModelCodec,
} from '../../src/lib/convert/index.js';

const id = (type, number) => `${resourceInfo[type].id}:${number}`;

/** view.012.png → 12 (the names extract gives files), else undefined. */
function numberFromExportName(name) {
  const m = /^[a-z]+\.(\d{1,5})\./i.exec(name);
  return m ? Number(m[1]) : undefined;
}

function table(rows, columns) {
  // columns: [{ key, title, align }]
  const widths = columns.map((c) => Math.max(c.title.length, ...rows.map((r) => String(r[c.key] ?? '').length)));
  const line = (cells) => cells.map((cell, i) => (columns[i].align === 'right' ? String(cell).padStart(widths[i]) : String(cell).padEnd(widths[i]))).join('  ').trimEnd();
  return [line(columns.map((c) => c.title)), line(widths.map((w) => '-'.repeat(w))), ...rows.map((r) => line(columns.map((c) => r[c.key] ?? '')))].join('\n');
}

/** Union of the converter-specific options of every exporter / importer, for the option parser. */
function converterOptions(list) {
  const out = {};
  for (const conv of list) {
    for (const [name, spec] of Object.entries(conv.options ?? {})) {
      if (!out[name]) out[name] = { ...spec, description: `${spec.description ?? ''} [${conv.format}]` };
      else if (!out[name].description.includes(`[${conv.format}]`)) out[name].description += ` [${conv.format}]`;
    }
  }
  return out;
}

function allExporters() {
  const all = [];
  for (let t = 0; t < NUM_RESOURCE_TYPES; t++) all.push(...listExporters(t));
  return [...new Set(all)];
}

function allImporters() {
  const all = [];
  for (let t = 0; t < NUM_RESOURCE_TYPES; t++) all.push(...listImporters(t));
  return [...new Set(all)];
}

function pickOptions(opts, list) {
  const keys = new Set(list.flatMap((c) => Object.keys(c.options ?? {}).map((k) => k.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase()))));
  const out = {};
  for (const k of keys) if (opts[k] !== undefined) out[k] = opts[k];
  return out;
}

// ---- info ----------------------------------------------------------------------------------------

defineCommand({
  name: 'info',
  group: 'Inspect',
  summary: 'Show a game\'s name, engine version, detected traits and resource counts',
  usage: 'info',
  game: 'read',
  examples: ['info -g ~/games/kq4', 'info --json'],
  async run({ game, gameDir }) {
    const counts = {};
    for (const t of game.presentTypes()) counts[resourceInfo[t].id] = game.list(t).length;
    const sources = [...game.files.keys()].filter((p) => /\.sc$/i.test(p)).length;
    const data = {
      // Original Sierra games have no game.ini: fall back to the folder's name.
      name: game.ini.get('Game', 'Name') ?? basename(gameDir),
      version: describeVersion(game.version),
      language: game.ini.get('Game', 'Language', null),
      resources: game.resources.length,
      counts,
      files: game.files.size,
      scriptSources: sources,
      warnings: game.warnings,
      traits: { ...game.version },
    };
    const text = [
      `${data.name}  (${data.version})`,
      `${data.resources} resources in ${data.files} files; ${sources} script source file${sources === 1 ? '' : 's'}${data.language ? `; script language: ${data.language === 'sci' ? 'Sierra' : 'SCI Studio'}` : ''}`,
      '',
      Object.entries(counts).map(([k, v]) => `  ${k.padEnd(8)} ${String(v).padStart(5)}`).join('\n'),
      data.warnings.length ? `\nWarnings:\n${data.warnings.map((w) => `  ${w}`).join('\n')}` : '',
      '\nTraits:',
      Object.entries(data.traits).map(([k, v]) => `  ${k}: ${v}`).join('\n'),
    ].join('\n');
    return { data, text };
  },
});

// ---- list ----------------------------------------------------------------------------------------

defineCommand({
  name: 'list',
  group: 'Inspect',
  summary: 'List resources (all, or the selected types / resources)',
  usage: 'list [SELECTOR...]',
  description: `Selectors: a type (view), one resource (view:0, view.000, 0.v56), a range (view:0-10), a name from game.ini (script:Main) or "all". Types: ${typeNames().join(', ')}.`,
  args: [{ name: 'SELECTOR', description: 'What to list (default: everything)' }],
  options: {
    named: { type: 'boolean', description: 'Only resources that have a name in game.ini' },
  },
  game: 'read',
  examples: ['list', 'list view pic', 'list script --json', 'list view:0-99'],
  async run({ game, args, opts }) {
    const selected = selectResources(game, args.length ? args : ['all']);
    let rows = selected.map(({ type, number }) => {
      const blob = game.get(type, number);
      return {
        resource: id(type, number),
        type: resourceInfo[type].id,
        number,
        name: game.getResourceName(type, number),
        size: blob.decompressedSize,
        stored: blob.compressedSize,
        compression: blob.compression,
        file: blob.file,
      };
    });
    if (opts.named) rows = rows.filter((r) => r.name);
    const text = rows.length
      ? table(rows.map((r) => ({ ...r, name: r.name ?? '' })), [
        { key: 'resource', title: 'Resource' }, { key: 'name', title: 'Name' }, { key: 'size', title: 'Size', align: 'right' },
        { key: 'stored', title: 'Stored', align: 'right' }, { key: 'compression', title: 'Compression' }, { key: 'file', title: 'File' }])
      : 'No resources match.';
    return { data: rows, text };
  },
});

// ---- files ---------------------------------------------------------------------------------------

defineCommand({
  name: 'files',
  group: 'Inspect',
  summary: 'List the files in the game folder (sources, headers, packages…)',
  usage: 'files [PREFIX]',
  args: [{ name: 'PREFIX', description: 'Only paths starting with this, e.g. src/' }],
  game: 'read',
  examples: ['files src/', 'files --json'],
  async run({ game, args }) {
    const prefix = (args[0] ?? '').toLowerCase();
    const rows = [...game.files.entries()]
      .filter(([p]) => p.toLowerCase().startsWith(prefix))
      .map(([path, bytes]) => ({ path, size: bytes.length }))
      .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));
    return { data: rows, text: rows.map((r) => `${String(r.size).padStart(9)}  ${r.path}`).join('\n') || 'No files match.' };
  },
});

// ---- formats -------------------------------------------------------------------------------------

defineCommand({
  name: 'formats',
  group: 'Inspect',
  summary: 'List the export and import formats for each resource type',
  usage: 'formats [TYPE...]',
  examples: ['formats', 'formats view pic', 'formats --json'],
  async run({ args }) {
    const types = args.length ? args.map(parseType) : Array.from({ length: NUM_RESOURCE_TYPES }, (_, i) => i);
    const describe = (c) => ({
      format: c.format,
      extension: c.extension ?? c.extensions?.join(','),
      description: c.description,
      default: Boolean(c.isDefault),
      options: Object.fromEntries(Object.entries(c.options ?? {}).map(([k, v]) => [k, { type: v.type, description: v.description, default: v.default, choices: v.choices }])),
    });
    // The generic json format only applies to types with a model codec.
    const applies = (t) => (c) => c.format !== 'json' || Boolean(getModelCodec(t));
    const data = types.map((t) => ({
      type: resourceInfo[t].id,
      export: listExporters(t).filter(applies(t)).map(describe),
      import: listImporters(t).filter(applies(t)).map(describe),
      json: Boolean(getModelCodec(t)),
    }));
    const text = data.map((d) => {
      const fmt = (c) => {
        const o = Object.entries(c.options);
        return `    ${c.format.padEnd(10)} ${c.description}${c.default ? ' (default)' : ''}${o.length ? `\n${o.map(([k, v]) => `${' '.repeat(18)}--${k}${v.type === 'boolean' ? '' : ` <${v.type}>`}  ${v.description ?? ''}${v.choices ? ` (${v.choices.join('|')})` : ''}`).join('\n')}` : ''}`;
      };
      return `${d.type}\n  export:\n${d.export.map(fmt).join('\n')}\n  import:\n${d.import.map(fmt).join('\n')}`;
    }).join('\n\n');
    return { data, text };
  },
});

// ---- extract -------------------------------------------------------------------------------------

defineCommand({
  name: 'extract',
  group: 'Resources',
  summary: 'Export resources to files (patch files, PNG/TIFF, MIDI, WAV, text, JSON…)',
  usage: 'extract SELECTOR... [--format FORMAT] [--out DIR] [--stdout]',
  description: `Each selected resource is converted with --format (default: the type's default format; see "formats").
Files are named <type>.<NNN>[.<part>].<ext> (patch files keep their usual names, e.g. view.000 or 0.v56).
With --stdout the single resulting file is written to standard output instead (with --json, its text or base64 is
included in the JSON). Format-specific options (e.g. --screen for pics) are listed by "formats".`,
  args: [{ name: 'SELECTOR', description: 'Resources to export: view:0, view:0-10, view, script:Main, view.000, all …' }],
  options: {
    format: { type: 'string', alias: 'f', description: 'Output format (see "formats"); default depends on the type' },
    out: { type: 'string', alias: 'o', description: 'Output folder', default: '.' },
    stdout: { type: 'boolean', description: 'Write the (single) output file to stdout' },
  },
  extendOptions: () => converterOptions(allExporters()),
  game: 'read',
  examples: [
    'extract view:0 --format png --out sprites',
    'extract pic:100 --format tiff --screen visual',
    'extract all --format patch --out patches',
    'extract text:0 --format txt --stdout',
    'extract sound:1 --format mid',
  ],
  async run({ game, args, opts, log }) {
    if (!args.length) throw new UsageError('Say which resources to extract, e.g. "extract view:0" or "extract all"');
    const selected = selectResources(game, args);
    const files = [];
    const failed = [];
    const outputs = [];
    for (const { type, number } of selected) {
      const blob = game.get(type, number);
      const format = opts.format ?? defaultExportFormat(type, game, blob);
      try {
        const options = pickOptions(opts, listExporters(type));
        const items = await exportResource(game, blob, format, options);
        for (const item of items) outputs.push({ resource: id(type, number), format, ...item });
      } catch (e) {
        failed.push({ resource: id(type, number), format, error: e.message });
        log(`error: ${id(type, number)}: ${e.message}`);
      }
    }
    if (opts.stdout) {
      if (outputs.length !== 1) throw new CliError(`--stdout needs exactly one output file, but this produced ${outputs.length}. Use --out instead.`, { code: 'usage', exitCode: 2 });
      const [item] = outputs;
      const isText = typeof item.bytes === 'string';
      if (opts.json) {
        return {
          ok: failed.length === 0,
          data: { resource: item.resource, format: item.format, name: item.name, ...(isText ? { text: item.bytes } : { base64: Buffer.from(item.bytes).toString('base64') }), failed },
        };
      }
      process.stdout.write(isText ? item.bytes : Buffer.from(item.bytes));
      return { ok: failed.length === 0, text: '' };
    }
    for (const item of outputs) {
      const path = await writeOutput(opts.out, item.name, item.bytes);
      files.push({ resource: item.resource, format: item.format, path });
    }
    const text = [
      ...files.map((f) => `${f.resource.padEnd(14)} → ${f.path}`),
      failed.length ? `\n${failed.length} resource${failed.length === 1 ? '' : 's'} failed:\n${failed.map((f) => `  ${f.resource}: ${f.error}`).join('\n')}` : '',
    ].join('\n').trim();
    return { ok: failed.length === 0, data: { files, failed }, text: text || 'Nothing was exported.' };
  },
});

// ---- import --------------------------------------------------------------------------------------

defineCommand({
  name: 'import',
  group: 'Resources',
  summary: 'Import files as resources (patch files, images, MIDI, text, JSON…)',
  usage: 'import FILE... [--as TYPE:NUMBER] [--format FORMAT] [--name NAME] [--replace]',
  description: `Patch files (view.012, 12.v56 …) carry their type and number in the name. For other files, give the
target with --as view:12 (or --type view; the number then defaults to the first free one). The format is detected
from the file (extension / content) unless --format is given; see "formats" for what each type accepts.
An existing resource is only overwritten with --replace. With --together, all files go to one importer call (e.g.
several images become the cels of one view).`,
  args: [{ name: 'FILE', description: 'Files to import' }],
  options: {
    as: { type: 'string', description: 'Target resource, e.g. view:12' },
    type: { type: 'string', alias: 't', description: 'Target resource type (when the number should be picked automatically)' },
    format: { type: 'string', alias: 'f', description: 'Input format (see "formats"); default: detected' },
    name: { type: 'string', description: 'Name to give the resource in game.ini' },
    replace: { type: 'boolean', description: 'Allow overwriting an existing resource' },
    together: { type: 'boolean', description: 'Pass all files to the importer at once' },
  },
  extendOptions: () => converterOptions(allImporters()),
  game: 'write',
  examples: [
    'import view.012 pic.003',
    'import hero.png --as view:12 --name Hero',
    'import room.png --as pic:5 --replace',
    'import theme.mid --as sound:10',
    'import text.005.json --as text:5 --replace',
  ],
  async run({ game, args, opts, log }) {
    if (!args.length) throw new UsageError('Give the files to import');
    let target = null;
    if (opts.as) target = parseSingle(game, opts.as);
    const typeOption = opts.type !== undefined ? parseType(opts.type) : target?.type;
    const inputs = [];
    for (const path of args) inputs.push({ name: basename(path), bytes: await readInput(path) });
    const groups = opts.together ? [inputs] : inputs.map((f) => [f]);
    if (target && groups.length > 1) throw new UsageError('--as names one resource; use --together to combine several files into it, or import them one at a time');
    const imported = [];
    for (const files of groups) {
      const first = files[0];
      let type = typeOption;
      if (type === undefined) {
        // A patch file name (view.012, 12.v56) or one of our own export names (view.012.png, pic.003.json).
        const fromPatch = parsePatchFileName(first.name);
        const prefix = /^([a-z]+)\.\d{1,5}\./i.exec(first.name);
        if (fromPatch) type = fromPatch.type;
        else if (prefix && isTypeName(prefix[1])) type = parseType(prefix[1]);
      }
      if (type === undefined) throw new UsageError(`Can't tell what kind of resource ${first.name} is: use --as TYPE:NUMBER or --type TYPE`);
      const importer = opts.format ? getImporter(type, opts.format) : detectImporter(type, first.name, first.bytes);
      if (!importer) {
        const formats = listImporters(type).map((i) => `${i.format}${i.extensions?.length ? ` (.${i.extensions.join(', .')})` : ''}`);
        throw new UsageError(`${opts.format ? `No "${opts.format}" importer` : `Don't know how to import ${first.name}`} for ${resourceInfo[type].id} resources. Formats: ${formats.join(', ')}`);
      }
      const number = target?.number;
      const existing = number !== undefined ? game.get(type, number) : undefined;
      const results = await importer.run(game, { type, number, files, existing }, pickOptions(opts, listImporters(type)));
      for (const r of results) {
        const t = r.type ?? type;
        // Numbers come from --as, the importer (e.g. a patch file name, or our export names), else the first free one.
        const n = r.number ?? numberFromExportName(first.name) ?? game.nextFreeNumber(t);
        if (game.has(t, n) && !opts.replace) {
          throw new CliError(`${id(t, n)} already exists. Add --replace to overwrite it, or choose another number with --as.`, { code: 'exists' });
        }
        game.put(t, n, r.bytes, { name: r.name ?? opts.name });
        imported.push({ resource: id(t, n), format: importer.format, from: files.map((f) => f.name), size: r.bytes.length });
        log(`imported ${files.map((f) => f.name).join(', ')} → ${id(t, n)}`);
      }
    }
    return { data: { imported }, text: imported.map((i) => `${i.from.join(', ')} → ${i.resource} (${i.format}, ${i.size} bytes)`).join('\n') };
  },
});

// ---- validate ------------------------------------------------------------------------------------

defineCommand({
  name: 'validate',
  group: 'Inspect',
  summary: 'Decode every resource and report the ones that are damaged or unreadable',
  usage: 'validate [SELECTOR...]',
  game: 'read',
  examples: ['validate', 'validate view pic --json'],
  async run({ game, args }) {
    const selected = selectResources(game, args.length ? args : ['all']);
    const problems = [];
    let decoded = 0;
    for (const { type, number } of selected) {
      const blob = game.get(type, number);
      try {
        const bytes = blob.data;
        const codec = getModelCodec(type);
        if (codec) codec.read(bytes, game.version, { game, number });
        decoded++;
      } catch (e) {
        problems.push({ resource: id(type, number), file: blob.file, error: e.message });
      }
    }
    const data = { checked: selected.length, decoded, problems, warnings: game.warnings };
    const text = problems.length
      ? `${problems.length} of ${selected.length} resources have problems:\n${problems.map((p) => `  ${p.resource} (${p.file}): ${p.error}`).join('\n')}`
      : `All ${selected.length} resources decode cleanly.${game.warnings.length ? `\nWarnings:\n${game.warnings.map((w) => `  ${w}`).join('\n')}` : ''}`;
    return { ok: problems.length === 0, data, text };
  },
});

