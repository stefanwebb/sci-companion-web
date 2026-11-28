// Command registry and option parsing for the CLI.
//
// A command module calls defineCommand() at import time:
//
//   defineCommand({
//     name: 'list',                       // or 'audio list' for a sub-command
//     group: 'Inspect',                   // heading in `help`
//     summary: 'List the resources of a game',
//     usage: 'list [TYPE...]',            // shown after the program name
//     description: 'Longer help text…',
//     args: [{ name: 'TYPE', description: '…', variadic: true }],   // documentation only
//     options: {
//       names: { type: 'boolean', description: 'Only resources with a name' },
//       out:   { type: 'string', alias: 'o', description: 'Output folder', default: '.' },
//       index: { type: 'number', description: '…' },
//       tag:   { type: 'string', multiple: true, description: 'May be repeated' },
//     },
//     game: 'read' | 'write' | 'none',    // whether the command opens the game folder (and saves it)
//     examples: ['list view pic', 'list --json'],
//     async run(ctx) { return { data, text }; },
//   });
//
// run() receives ctx = { args, opts, game, gameDir, cli } (see main.js) and returns
//   data: a JSON-serializable result (printed with --json), and
//   text: optional human-readable output (printed otherwise; defaults to a rendering of data).

import { UsageError } from './errors.js';

/** @type {Map<string, object>} */
export const commands = new Map();

/** Options every command accepts. */
export const globalOptions = {
  game: { type: 'string', alias: 'g', description: 'Game folder (the one with resource.map). Default: $SCI_GAME, else the current folder' },
  json: { type: 'boolean', description: 'Print machine-readable JSON instead of text' },
  'dry-run': { type: 'boolean', alias: 'n', description: 'Do everything except write to the game folder; report what would change' },
  backup: { type: 'boolean', description: 'Before changing game files, copy the originals to <game>/.sci-backup/<time>/' },
  quiet: { type: 'boolean', alias: 'q', description: 'No progress messages on stderr' },
  help: { type: 'boolean', alias: 'h', description: 'Show help for the command' },
};

export function defineCommand(spec) {
  if (commands.has(spec.name)) throw new Error(`Command "${spec.name}" is defined twice`);
  commands.set(spec.name, { game: 'none', options: {}, args: [], examples: [], ...spec });
}

/** Finds the command named by the leading positional words (longest match: "audio list" beats "audio"). */
export function findCommand(words) {
  for (let n = Math.min(3, words.length); n > 0; n--) {
    const name = words.slice(0, n).join(' ');
    if (commands.has(name)) return { command: commands.get(name), consumed: n };
  }
  return null;
}

function camel(name) {
  return name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function closest(word, candidates) {
  let best = null;
  let bestScore = Infinity;
  for (const c of candidates) {
    // Levenshtein distance, small inputs only.
    const a = word;
    const b = c;
    const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) dp[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
    }
    const score = dp[a.length][b.length];
    if (score < bestScore) { bestScore = score; best = c; }
  }
  return bestScore <= Math.max(2, Math.floor(word.length / 3)) ? best : null;
}

/**
 * Parses argv tokens against an option schema.
 * @returns {{ positional: string[], opts: Record<string, any> }} option keys are camelCased
 */
export function parseArgs(tokens, schema) {
  const byAlias = new Map();
  for (const [name, spec] of Object.entries(schema)) if (spec.alias) byAlias.set(spec.alias, name);
  const positional = [];
  const opts = {};
  for (const [name, spec] of Object.entries(schema)) {
    if (spec.default !== undefined) opts[camel(name)] = spec.default;
    else if (spec.multiple) opts[camel(name)] = [];
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--') {
      positional.push(...tokens.slice(i + 1));
      break;
    }
    let name;
    let inline;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      name = eq > 0 ? token.slice(2, eq) : token.slice(2);
      inline = eq > 0 ? token.slice(eq + 1) : undefined;
      if (!(name in schema) && name.startsWith('no-') && schema[name.slice(3)]?.type === 'boolean') {
        opts[camel(name.slice(3))] = false;
        continue;
      }
    } else if (/^-[a-zA-Z]$/.test(token)) {
      name = byAlias.get(token.slice(1));
      if (!name) throw new UsageError(`Unknown option ${token}`);
    } else {
      positional.push(token);
      continue;
    }
    const spec = schema[name];
    if (!spec) {
      const guess = closest(name, Object.keys(schema));
      throw new UsageError(`Unknown option --${name}${guess ? ` (did you mean --${guess}?)` : ''}`);
    }
    let value;
    if (spec.type === 'boolean') {
      value = inline === undefined ? true : !/^(false|0|no|off)$/i.test(inline);
    } else {
      value = inline ?? tokens[++i];
      if (value === undefined) throw new UsageError(`Option --${name} needs a value`);
      if (spec.type === 'number') {
        const n = Number(value);
        if (!Number.isFinite(n)) throw new UsageError(`Option --${name} must be a number, not "${value}"`);
        value = n;
      }
      if (spec.choices && !spec.choices.includes(value)) {
        throw new UsageError(`Option --${name} must be one of: ${spec.choices.join(', ')}`);
      }
    }
    const key = camel(name);
    if (spec.multiple) opts[key] = [...(opts[key] ?? []), value];
    else opts[key] = value;
  }
  return { positional, opts };
}

// ---- help text ------------------------------------------------------------------------------------

function optionLines(schema) {
  return Object.entries(schema).map(([name, spec]) => {
    const flag = `${spec.alias ? `-${spec.alias}, ` : '    '}--${name}${spec.type === 'boolean' ? '' : ` <${spec.placeholder ?? spec.type}>`}`;
    const extra = [
      spec.choices ? `one of: ${spec.choices.join(', ')}` : null,
      spec.default !== undefined && spec.type !== 'boolean' ? `default: ${spec.default}` : null,
      spec.multiple ? 'repeatable' : null,
    ].filter(Boolean).join('; ');
    return `  ${flag.padEnd(30)} ${spec.description ?? ''}${extra ? ` (${extra})` : ''}`;
  });
}

export function commandHelp(program, command) {
  const lines = [`${program} ${command.usage ?? command.name}`, '', command.summary];
  if (command.description) lines.push('', command.description.trim());
  if (command.args?.length) {
    lines.push('', 'Arguments:');
    for (const a of command.args) lines.push(`  ${a.name.padEnd(30)} ${a.description ?? ''}`);
  }
  if (Object.keys(command.options).length) lines.push('', 'Options:', ...optionLines(command.options));
  lines.push('', 'Global options:', ...optionLines(globalOptions));
  if (command.examples?.length) lines.push('', 'Examples:', ...command.examples.map((e) => `  ${program} ${e}`));
  return lines.join('\n');
}

export function overviewHelp(program) {
  const groups = new Map();
  for (const c of commands.values()) {
    if (c.hidden) continue;
    if (!groups.has(c.group)) groups.set(c.group, []);
    groups.get(c.group).push(c);
  }
  const lines = [
    `${program}: SCI Companion from the command line. Inspect, extract, convert, edit and build Sierra SCI0 – SCI1.1 games.`,
    '',
    `Usage: ${program} <command> [arguments] [options]      (game folder: --game DIR, $SCI_GAME or the current folder)`,
  ];
  for (const [group, list] of groups) {
    lines.push('', `${group}:`);
    for (const c of list) lines.push(`  ${c.name.padEnd(22)} ${c.summary}`);
  }
  lines.push('', `Run "${program} help <command>" for details, or "${program} help --json" for a machine-readable catalog.`);
  return lines.join('\n');
}

/** Machine-readable description of every command (for agents and docs). */
export function catalog() {
  return [...commands.values()].filter((c) => !c.hidden).map((c) => ({
    name: c.name,
    group: c.group,
    summary: c.summary,
    usage: c.usage ?? c.name,
    description: c.description?.trim(),
    args: c.args,
    options: Object.fromEntries(Object.entries(c.options).map(([k, v]) => [k, { type: v.type, alias: v.alias, description: v.description, default: v.default, choices: v.choices, multiple: v.multiple }])),
    game: c.game,
    examples: c.examples,
  }));
}
