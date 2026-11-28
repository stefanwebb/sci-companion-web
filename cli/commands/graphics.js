// Graphics commands: inspect views, pics, fonts, cursors and palettes, and a few targeted edits that would be
// awkward through JSON (cel placements, truncating a pic, palette entries). Converting graphics to and from
// PNG / TIFF / GIF / text is done by the generic `extract` / `import` commands (src/lib/convert/graphics.js).
// See cli/registry.js for defineCommand().

import { defineCommand } from '../registry.js';
import { selectResources } from '../selectors.js';
import { UsageError } from '../errors.js';
import { ResourceType, resourceInfo } from '../../src/lib/core/resource-types.js';
import { ViewFormat, PicFormat } from '../../src/lib/core/version.js';
import { readView, writeView, countCels, isViewScalable } from '../../src/lib/resources/view.js';
import { readPic, writePic, getPicTraits, validatePic } from '../../src/lib/resources/pic.js';
import { describeCommand, getBackgroundBitmap, getPriorityBars } from '../../src/lib/resources/pic-ops.js';
import { readFont } from '../../src/lib/resources/font.js';
import { readCursor } from '../../src/lib/resources/cursor.js';
import { readPalette, writePalette, countUsedColors, setPaletteColor, setPaletteUsed } from '../../src/lib/resources/palette.js';
import { getRasterLimits, setPlacement, celTargets, clampPlacement } from '../../src/lib/resources/raster-ops.js';

const GROUP = 'Graphics';
const id = (type, number) => `${resourceInfo[type].id}:${number}`;

/** Resolves selectors to resources of one type (a bare number means that type). */
function selectOfType(game, args, type) {
  if (!args.length) throw new UsageError(`Say which ${resourceInfo[type].plural.toLowerCase()}, e.g. ${resourceInfo[type].id}:0 or ${resourceInfo[type].id}`);
  const selectors = args.map((a) => (/^\d+(-\d+)?$/.test(a) ? `${resourceInfo[type].id}:${a}` : a));
  const list = selectResources(game, selectors);
  const wrong = list.find((r) => r.type !== type);
  if (wrong) throw new UsageError(`${id(wrong.type, wrong.number)} is not a ${resourceInfo[type].id}`);
  if (!list.length) throw new UsageError(`No ${resourceInfo[type].plural.toLowerCase()} match`);
  return list;
}

function viewFormatName(f) {
  return { [ViewFormat.EGA]: 'EGA', [ViewFormat.VGA1]: 'VGA (SCI1)', [ViewFormat.VGA1_1]: 'VGA (SCI1.1)', [ViewFormat.VGA2]: 'VGA (SCI2)' }[f] ?? String(f);
}

function picFormatName(f) {
  return { [PicFormat.EGA]: 'EGA (vector)', [PicFormat.VGA1]: 'VGA (SCI1)', [PicFormat.VGA1_1]: 'VGA (SCI1.1)', [PicFormat.VGA2]: 'VGA (SCI2)' }[f] ?? String(f);
}

function usedRanges(palette) {
  const out = [];
  let start = -1;
  for (let i = 0; i <= 256; i++) {
    const used = i < 256 && palette.colors[i].used;
    if (used && start < 0) start = i;
    if (!used && start >= 0) { out.push(start === i - 1 ? `${start}` : `${start}-${i - 1}`); start = -1; }
  }
  return out.join(',') || 'none';
}

const hex = (c) => `#${[c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;

// ---- view ---------------------------------------------------------------------------------------------

defineCommand({
  name: 'view info',
  group: GROUP,
  summary: 'Show a view\'s loops, cels, sizes, placements, mirrors and palette',
  usage: 'view info SELECTOR...',
  args: [{ name: 'SELECTOR', description: 'Views: view:0, view:0-10, view, or a bare number' }],
  game: 'read',
  examples: ['view info view:0', 'view info 0 --json', 'view info view'],
  async run({ game, args }) {
    const data = [];
    for (const { number } of selectOfType(game, args, ResourceType.View)) {
      const view = readView(game.getData(ResourceType.View, number), game.version);
      const loops = view.loops.map((l, li) => ({
        loop: li,
        mirrorOf: l.isMirror ? l.mirrorOf : null,
        cels: l.cels.map((c, ci) => ({ cel: ci, width: c.width, height: c.height, placement: { ...c.placement }, transparentColor: c.transparentColor })),
      }));
      const used = new Set();
      for (const l of view.loops) for (const c of l.cels) for (const p of c.pixels) if (p !== c.transparentColor) used.add(p);
      data.push({
        resource: id(ResourceType.View, number),
        name: game.getResourceName(ResourceType.View, number),
        format: viewFormatName(game.version.ViewFormat),
        loopCount: view.loops.length,
        celCount: countCels(view),
        loops,
        colorsUsed: used.size,
        palette: view.palette ? { usedEntries: countUsedColors(view.palette), ranges: usedRanges(view.palette) } : null,
        ...(game.version.ViewFormat === ViewFormat.VGA1_1 ? { scalable: isViewScalable(view, game.version), resolution: view.resolution } : {}),
      });
    }
    const text = data.map((v) => [
      `${v.resource}${v.name ? ` (${v.name})` : ''}: ${v.format}, ${v.loopCount} loop${v.loopCount === 1 ? '' : 's'}, ${v.celCount} cels, ${v.colorsUsed} colours`
        + `${v.palette ? `; embedded palette entries ${v.palette.ranges}` : ''}${v.scalable !== undefined ? `; ${v.scalable ? 'scalable' : 'not scalable'}` : ''}`,
      ...v.loops.map((l) => `  loop ${l.loop}: ${l.mirrorOf !== null ? `mirror of loop ${l.mirrorOf}, ` : ''}${l.cels.length} cel${l.cels.length === 1 ? '' : 's'}  `
        + l.cels.map((c) => `${c.width}x${c.height}@${c.placement.x},${c.placement.y}${c.transparentColor !== l.cels[0].transparentColor || c.cel === 0 ? ` t${c.transparentColor}` : ''}`).join('  ')),
    ].join('\n')).join('\n\n');
    return { data, text };
  },
});

defineCommand({
  name: 'view set-placement',
  group: GROUP,
  summary: 'Set the placement (origin offset) of cels of a view',
  usage: 'view set-placement SELECTOR --x X --y Y [--loop L [--cel C]]',
  description: 'Without --loop every cel of the view changes; with --loop only that loop\'s cels; with --cel only that cel. Mirror loops follow their source (their x is negated). Values are clamped to what the format can store (SCI0/SCI1: x -128..127, y 0..127).',
  args: [{ name: 'SELECTOR', description: 'One or more views' }],
  options: {
    x: { type: 'number', description: 'Horizontal offset' },
    y: { type: 'number', description: 'Vertical offset' },
    loop: { type: 'number', description: 'Only this loop' },
    cel: { type: 'number', description: 'Only this cel of --loop' },
  },
  game: 'write',
  examples: ['view set-placement view:0 --x 0 --y 0', 'view set-placement view:12 --loop 2 --cel 0 --x -3 --y 1'],
  async run({ game, args, opts }) {
    if (opts.x === undefined || opts.y === undefined) throw new UsageError('Give both --x and --y');
    if (opts.cel !== undefined && opts.loop === undefined) throw new UsageError('--cel needs --loop');
    const limits = getRasterLimits('view', game.version);
    const changed = [];
    for (const { number } of selectOfType(game, args, ResourceType.View)) {
      const view = readView(game.getData(ResourceType.View, number), game.version);
      if (opts.loop !== undefined && !view.loops[opts.loop]) throw new UsageError(`view:${number} has no loop ${opts.loop} (it has ${view.loops.length})`);
      if (opts.cel !== undefined && !view.loops[opts.loop].cels[opts.cel]) throw new UsageError(`Loop ${opts.loop} of view:${number} has no cel ${opts.cel}`);
      const scope = opts.cel !== undefined ? 'cel' : opts.loop !== undefined ? 'loop' : 'view';
      const targets = celTargets(view, scope, opts.loop ?? 0, opts.cel ?? 0);
      const next = setPlacement(view, targets, opts.x, opts.y, limits);
      game.put(ResourceType.View, number, writeView(next, game.version));
      const p = clampPlacement(opts.x, opts.y, limits);
      changed.push({ resource: id(ResourceType.View, number), cels: targets.length, placement: p });
    }
    return { data: { changed }, text: changed.map((c) => `${c.resource}: ${c.cels} cel${c.cels === 1 ? '' : 's'} → placement ${c.placement.x},${c.placement.y}`).join('\n') };
  },
});

// ---- pic ----------------------------------------------------------------------------------------------

function commandJSON(c) {
  const out = {};
  for (const [k, v] of Object.entries(c)) {
    if (k === 'pixels') continue; // a background image's pixels: use extract --format png/json for those
    out[k] = ArrayBuffer.isView(v) ? Array.from(v) : v;
  }
  return out;
}

defineCommand({
  name: 'pic info',
  group: GROUP,
  summary: 'Show a pic\'s format, size, command counts, background image and palette',
  usage: 'pic info SELECTOR...',
  args: [{ name: 'SELECTOR', description: 'Pics: pic:100, pic, or a bare number' }],
  game: 'read',
  examples: ['pic info pic:100', 'pic info pic --json'],
  async run({ game, args }) {
    const data = [];
    for (const { number } of selectOfType(game, args, ResourceType.Pic)) {
      const bytes = game.getData(ResourceType.Pic, number);
      const pic = readPic(bytes, game.version);
      const counts = {};
      for (const c of pic.commands) counts[c.type] = (counts[c.type] ?? 0) + 1;
      const bg = getBackgroundBitmap(pic);
      data.push({
        resource: id(ResourceType.Pic, number),
        name: game.getResourceName(ResourceType.Pic, number),
        format: picFormatName(game.version.PicFormat),
        width: pic.width,
        height: pic.height,
        size: bytes.length,
        commands: pic.commands.length,
        commandCounts: counts,
        background: bg ? { x: bg.x, y: bg.y, width: bg.width, height: bg.height, transparentColor: bg.transparentColor } : null,
        palette: pic.palette ? { usedEntries: countUsedColors(pic.palette), ranges: usedRanges(pic.palette) } : null,
        priorityBars: getPicTraits(game.version).canChangePriorityLines ? [...getPriorityBars(pic)] : null,
        warnings: validatePic(pic, game.version),
      });
    }
    const text = data.map((p) => [
      `${p.resource}${p.name ? ` (${p.name})` : ''}: ${p.format}, ${p.width}x${p.height}, ${p.commands} commands, ${p.size} bytes`,
      `  ${Object.entries(p.commandCounts).map(([k, v]) => `${k} ${v}`).join(', ') || 'no commands'}`,
      p.background ? `  background image ${p.background.width}x${p.background.height} at ${p.background.x},${p.background.y} (transparent ${p.background.transparentColor})` : null,
      p.palette ? `  embedded palette entries ${p.palette.ranges} (${p.palette.usedEntries} used)` : null,
      p.priorityBars ? `  priority bars ${p.priorityBars.join(' ')}` : null,
      ...p.warnings.map((w) => `  warning: ${w.replace(/\n/g, ' ')}`),
    ].filter(Boolean).join('\n')).join('\n\n');
    return { data, text };
  },
});

defineCommand({
  name: 'pic commands',
  group: GROUP,
  summary: 'List a pic\'s drawing commands (numbered), optionally a range',
  usage: 'pic commands SELECTOR [--from N] [--to M]',
  description: 'Each line is "index  description" as in the pic editor. With --json each command also has its fields (background image pixels are left out). Use "pic truncate" to cut a pic back, or "extract --format json" to edit commands.',
  args: [{ name: 'SELECTOR', description: 'One pic' }],
  options: {
    from: { type: 'number', description: 'First command (default 0)' },
    to: { type: 'number', description: 'Last command, inclusive (default: the last)' },
  },
  game: 'read',
  examples: ['pic commands pic:100', 'pic commands 100 --from 10 --to 20 --json'],
  async run({ game, args, opts }) {
    const list = selectOfType(game, args, ResourceType.Pic);
    if (list.length !== 1) throw new UsageError('pic commands lists one pic at a time');
    const pic = readPic(game.getData(ResourceType.Pic, list[0].number), game.version);
    const from = Math.max(0, opts.from ?? 0);
    const to = Math.min(pic.commands.length - 1, opts.to ?? pic.commands.length - 1);
    const rows = [];
    for (let i = from; i <= to; i++) rows.push({ index: i, description: describeCommand(pic.commands[i]), command: commandJSON(pic.commands[i]) });
    const w = String(Math.max(0, to)).length;
    return {
      data: { resource: id(ResourceType.Pic, list[0].number), total: pic.commands.length, commands: rows },
      text: rows.map((r) => `${String(r.index).padStart(w)}  ${r.description}`).join('\n') || 'No commands in that range.',
    };
  },
});

defineCommand({
  name: 'pic truncate',
  group: GROUP,
  summary: 'Keep only the first N commands of a pic',
  usage: 'pic truncate SELECTOR --at N',
  description: 'Removes command N and everything after it (see "pic commands" for the numbers).',
  args: [{ name: 'SELECTOR', description: 'One or more pics' }],
  options: { at: { type: 'number', description: 'Number of commands to keep' } },
  game: 'write',
  examples: ['pic truncate pic:100 --at 25'],
  async run({ game, args, opts }) {
    if (opts.at === undefined || !Number.isInteger(opts.at) || opts.at < 0) throw new UsageError('Give --at N (the number of commands to keep)');
    const changed = [];
    for (const { number } of selectOfType(game, args, ResourceType.Pic)) {
      const pic = readPic(game.getData(ResourceType.Pic, number), game.version);
      const before = pic.commands.length;
      if (opts.at >= before) {
        changed.push({ resource: id(ResourceType.Pic, number), before, after: before });
        continue;
      }
      game.put(ResourceType.Pic, number, writePic({ ...pic, commands: pic.commands.slice(0, opts.at) }, game.version));
      changed.push({ resource: id(ResourceType.Pic, number), before, after: opts.at });
    }
    return { data: { changed }, text: changed.map((c) => `${c.resource}: ${c.before} → ${c.after} commands${c.before === c.after ? ' (unchanged)' : ''}`).join('\n') };
  },
});

// ---- font / cursor --------------------------------------------------------------------------------------

defineCommand({
  name: 'font info',
  group: GROUP,
  summary: 'Show a font\'s line height, character count and glyph sizes',
  usage: 'font info SELECTOR...',
  args: [{ name: 'SELECTOR', description: 'Fonts: font:0, font, or a bare number' }],
  game: 'read',
  examples: ['font info font:0', 'font info font --json'],
  async run({ game, args }) {
    const data = [];
    for (const { number } of selectOfType(game, args, ResourceType.Font)) {
      const font = readFont(game.getData(ResourceType.Font, number), game.version);
      const widths = font.chars.map((c) => c.width);
      data.push({
        resource: id(ResourceType.Font, number),
        name: game.getResourceName(ResourceType.Font, number),
        lineHeight: font.lineHeight,
        chars: font.chars.length,
        maxWidth: Math.max(0, ...widths),
        maxHeight: Math.max(0, ...font.chars.map((c) => c.height)),
        monospaced: widths.slice(32, 127).every((w) => w === widths[32]),
        glyphs: font.chars.map((c, i) => ({ code: i, width: c.width, height: c.height })),
      });
    }
    const text = data.map((f) => `${f.resource}${f.name ? ` (${f.name})` : ''}: ${f.chars} characters, line height ${f.lineHeight}, glyphs up to ${f.maxWidth}x${f.maxHeight}${f.monospaced ? ', monospaced' : ''}`).join('\n');
    return { data, text };
  },
});

defineCommand({
  name: 'cursor info',
  group: GROUP,
  summary: 'Show a cursor\'s hot spot and pixels',
  usage: 'cursor info SELECTOR...',
  args: [{ name: 'SELECTOR', description: 'Cursors: cursor:999, cursor, or a bare number' }],
  game: 'read',
  examples: ['cursor info cursor:999'],
  async run({ game, args }) {
    const data = [];
    for (const { number } of selectOfType(game, args, ResourceType.Cursor)) {
      const cursor = readCursor(game.getData(ResourceType.Cursor, number), game.version);
      const rows = [];
      for (let y = 0; y < 16; y++) rows.push(Array.from(cursor.pixels.subarray(y * 16, y * 16 + 16), (p) => '#.  o'[p === 0 ? 0 : p === 1 ? 1 : p === 2 ? 2 : 4]).join(''));
      data.push({ resource: id(ResourceType.Cursor, number), hotspot: { ...cursor.hotspot }, rows });
    }
    const text = data.map((c) => `${c.resource}: hot spot ${c.hotspot.x},${c.hotspot.y}  (# black, . white, o grey)\n${c.rows.map((r) => `  |${r}|`).join('\n')}`).join('\n\n');
    return { data, text };
  },
});

// ---- palette --------------------------------------------------------------------------------------------

defineCommand({
  name: 'palette info',
  group: GROUP,
  summary: 'Show a palette\'s used entries and colours',
  usage: 'palette info SELECTOR... [--all]',
  description: 'Text output lists the used entries (with --all every entry); --json always includes all 256 entries.',
  args: [{ name: 'SELECTOR', description: 'Palettes: palette:999, palette, or a bare number' }],
  options: { all: { type: 'boolean', description: 'List unused entries too' } },
  game: 'read',
  examples: ['palette info palette:999', 'palette info 999 --json'],
  async run({ game, args, opts }) {
    const data = [];
    for (const { number } of selectOfType(game, args, ResourceType.Palette)) {
      const palette = readPalette(game.getData(ResourceType.Palette, number));
      data.push({
        resource: id(ResourceType.Palette, number),
        form: palette.compression === 'none' ? 'long (SCI1.0)' : palette.compression === 'header' ? 'short (SCI1.1)' : palette.compression,
        usedEntries: countUsedColors(palette),
        usedRanges: usedRanges(palette),
        entries: palette.colors.map((c, i) => ({ index: i, r: c.r, g: c.g, b: c.b, hex: hex(c), used: c.used })),
      });
    }
    const text = data.map((p) => [
      `${p.resource}: ${p.form} form, ${p.usedEntries} used entries (${p.usedRanges})`,
      ...p.entries.filter((e) => opts.all || e.used).map((e) => `  ${String(e.index).padStart(3)}  ${e.hex}  ${String(e.r).padStart(3)} ${String(e.g).padStart(3)} ${String(e.b).padStart(3)}${e.used ? '' : '  (unused)'}`),
    ].join('\n')).join('\n\n');
    return { data, text };
  },
});

defineCommand({
  name: 'palette set',
  group: GROUP,
  summary: 'Change palette entries (colour and/or used flag)',
  usage: 'palette set SELECTOR --index I[-J] [--color RRGGBB] [--used | --no-used]',
  description: 'Sets every entry in the index range to the colour (when given) and the used flag (when given). Setting a colour on an unused entry marks it used unless --no-used is given.',
  args: [{ name: 'SELECTOR', description: 'One or more palettes' }],
  options: {
    index: { type: 'string', description: 'Entry or range, e.g. 16 or 16-31' },
    color: { type: 'string', description: 'Hex colour, e.g. ff8800' },
    used: { type: 'boolean', description: 'Mark the entries used (--no-used: unused)' },
  },
  game: 'write',
  examples: ['palette set palette:999 --index 200 --color ff0000', 'palette set 999 --index 240-254 --no-used'],
  async run({ game, args, opts }) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(opts.index ?? '');
    if (!m) throw new UsageError('Give --index N or --index N-M (0-255)');
    const from = Number(m[1]), to = Number(m[2] ?? m[1]);
    if (from > to || to > 255) throw new UsageError(`--index ${opts.index} is not a range within 0-255`);
    let rgb;
    if (opts.color !== undefined) {
      const c = /^#?([0-9a-f]{6})$/i.exec(opts.color);
      if (!c) throw new UsageError(`--color must be a hex colour like ff8800, not "${opts.color}"`);
      const v = parseInt(c[1], 16);
      rgb = [v >> 16, (v >> 8) & 0xff, v & 0xff];
    }
    if (!rgb && opts.used === undefined) throw new UsageError('Give --color and/or --used / --no-used');
    const changed = [];
    for (const { number } of selectOfType(game, args, ResourceType.Palette)) {
      let palette = readPalette(game.getData(ResourceType.Palette, number));
      const indices = Array.from({ length: to - from + 1 }, (_, k) => from + k);
      if (rgb) for (const i of indices) palette = setPaletteColor(palette, i, rgb[0], rgb[1], rgb[2], opts.used === undefined ? undefined : opts.used);
      else palette = setPaletteUsed(palette, indices, opts.used);
      game.put(ResourceType.Palette, number, writePalette(palette, game.version));
      changed.push({ resource: id(ResourceType.Palette, number), entries: `${from}${to !== from ? `-${to}` : ''}` });
    }
    return { data: { changed }, text: changed.map((c) => `${c.resource}: entries ${c.entries} changed`).join('\n') };
  },
});
