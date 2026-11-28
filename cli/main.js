// CLI dispatcher: finds the command, parses options, opens/saves the game, prints the result.
//
// Output contract (relied on by scripts and agents):
//   text mode:  human-readable result on stdout, progress and warnings on stderr.
//   --json:     exactly one JSON document on stdout:
//                 { "ok": true,  "command": "list", "data": …, "changes": { "written": [...], "deleted": [...] } }
//                 { "ok": false, "command": "list", "error": { "code": "usage", "message": "…" } }
//   exit code:  0 success, 1 failure (including compile errors), 2 usage error.

import { commands, globalOptions, findCommand, parseArgs, commandHelp, overviewHelp, catalog } from './registry.js';
import { resolveGameDir, openGame, saveGame } from './game-io.js';
import { CliError, UsageError } from './errors.js';
import './commands/index.js';

const PROGRAM = 'sci-companion';

function groupHelp(group, members) {
  return [`"${group}" commands:`, ...members.map((c) => `  ${c.name.padEnd(24)} ${c.summary}`), '', `Run "${PROGRAM} help ${members[0].name}" (etc.) for the options of one.`].join('\n');
}

function splitLeadingGlobals(argv) {
  // Global options may come before the command name: `sci-companion --json -g game list`.
  const leading = [];
  let i = 0;
  const byAlias = new Map(Object.entries(globalOptions).filter(([, s]) => s.alias).map(([n, s]) => [`-${s.alias}`, n]));
  while (i < argv.length && argv[i].startsWith('-')) {
    const token = argv[i];
    const name = token.startsWith('--') ? token.slice(2).split('=')[0] : byAlias.get(token);
    const spec = globalOptions[name];
    if (!spec) break;
    leading.push(token);
    i++;
    if (spec.type !== 'boolean' && !token.includes('=')) leading.push(argv[i++]);
  }
  return { leading, rest: argv.slice(i) };
}

function render(value, indent = '') {
  // Default text rendering for commands that don't provide their own.
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v !== 'object' || v === null)) return value.join('\n');
    return value.map((v) => render(v, indent)).join('\n');
  }
  return Object.entries(value).map(([k, v]) => {
    if (v && typeof v === 'object') return `${indent}${k}:\n${render(v, `${indent}  `)}`;
    return `${indent}${k}: ${v}`;
  }).join('\n');
}

/**
 * @param {string[]} argv
 * @param {{stdout?: (s: string) => void, stderr?: (s: string) => void}} [io] for tests
 * @returns {Promise<number>} exit code
 */
export async function main(argv, io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s));
  const err = io.stderr ?? ((s) => process.stderr.write(s));
  const { leading, rest } = splitLeadingGlobals(argv);
  const wantsJson = argv.includes('--json');
  let command = null;
  try {
    // Help: `help`, `help <command>`, `<command> --help`, or no arguments at all.
    if (!rest.length || rest[0] === 'help' || rest[0] === '--help' || rest[0] === '-h') {
      const topic = rest[0] === 'help' ? rest.slice(1).filter((t) => !t.startsWith('-')) : [];
      if (wantsJson && !topic.length) {
        out(`${JSON.stringify({ ok: true, command: 'help', data: { program: PROGRAM, globalOptions, commands: catalog() } }, null, 2)}\n`);
        return 0;
      }
      if (topic.length) {
        const found = findCommand(topic);
        if (found) out(`${commandHelp(PROGRAM, found.command)}\n`);
        else {
          // A command group such as "message" or "view": list its sub-commands.
          const prefix = `${topic.join(' ')} `;
          const members = [...commands.values()].filter((c) => c.name.startsWith(prefix));
          if (!members.length) throw new UsageError(`Unknown command "${topic.join(' ')}". Run "${PROGRAM} help" for the list.`);
          out(`${groupHelp(topic.join(' '), members)}\n`);
        }
      } else {
        out(`${overviewHelp(PROGRAM)}\n`);
      }
      return 0;
    }
    if (rest[0] === '--version' || rest[0] === 'version') {
      out('sci-companion 0.1.0\n');
      return 0;
    }

    const words = [];
    for (const token of rest) {
      if (token.startsWith('-')) break;
      words.push(token);
    }
    const found = findCommand(words);
    if (!found && words.length) {
      // A bare group name ("sci-companion message"): show what's in it.
      const members = [...commands.values()].filter((c) => c.name.startsWith(`${words[0]} `));
      if (members.length) {
        out(`${groupHelp(words[0], members)}\n`);
        return words.length === 1 ? 0 : 2;
      }
    }
    if (!found) {
      const names = [...commands.keys()];
      const guess = names.find((n) => n.startsWith(words[0] ?? '')) ?? null;
      throw new UsageError(`Unknown command "${words.slice(0, 2).join(' ') || rest[0]}".${guess ? ` Did you mean "${guess}"?` : ''} Run "${PROGRAM} help" for the list.`);
    }
    command = found.command;
    const tokens = [...leading, ...rest.slice(found.consumed)];
    const extra = command.extendOptions ? command.extendOptions(tokens) : {};
    const schema = { ...globalOptions, ...command.options, ...extra };
    const { positional, opts } = parseArgs(tokens, schema);
    if (opts.help) {
      out(`${commandHelp(PROGRAM, { ...command, options: { ...command.options, ...extra } })}\n`);
      return 0;
    }

    const log = (message) => { if (!opts.quiet) err(`${message}\n`); };
    const ctx = { args: positional, opts, game: null, gameDir: null, log, program: PROGRAM };
    if (command.game !== 'none') {
      ctx.gameDir = resolveGameDir(opts.game);
      ctx.game = await openGame(ctx.gameDir);
      for (const warning of ctx.game.warnings.slice(0, 20)) log(`warning: ${warning}`);
    }

    const result = (await command.run(ctx)) ?? {};
    let changes;
    if (command.game === 'write' && ctx.game) {
      changes = await saveGame(ctx.game, ctx.gameDir, { dryRun: opts.dryRun, backup: opts.backup });
      if (opts.dryRun) changes.dryRun = true;
    }
    const failed = result.ok === false;

    if (opts.json) {
      out(`${JSON.stringify({ ok: !failed, command: command.name, data: result.data ?? null, ...(changes ? { changes } : {}) }, null, 2)}\n`);
    } else {
      const text = result.text ?? render(result.data);
      if (text) out(text.endsWith('\n') ? text : `${text}\n`);
      if (changes && (changes.written.length || changes.deleted.length)) {
        const verb = opts.dryRun ? 'Would write' : 'Wrote';
        log(`${verb} ${changes.written.length} file${changes.written.length === 1 ? '' : 's'}${changes.deleted.length ? `, ${opts.dryRun ? 'would delete' : 'deleted'} ${changes.deleted.length}` : ''} in ${ctx.gameDir}${changes.backupDir ? ` (originals in ${changes.backupDir})` : ''}: ${[...changes.written, ...changes.deleted.map((d) => `-${d}`)].join(', ')}`);
      }
    }
    return failed ? (result.exitCode ?? 1) : 0;
  } catch (e) {
    const known = e instanceof CliError;
    const message = known ? e.message : `${e.message}`;
    if (wantsJson) {
      out(`${JSON.stringify({ ok: false, command: command?.name ?? null, error: { code: known ? e.code : 'internal', message, ...(e.details ? { details: e.details } : {}) } }, null, 2)}\n`);
    } else {
      err(`error: ${message}\n`);
      if (!known && process.env.SCI_DEBUG) err(`${e.stack}\n`);
      if (e instanceof UsageError && command) err(`Run "${PROGRAM} help ${command.name}" for usage.\n`);
    }
    return known ? e.exitCode : 1;
  }
}
