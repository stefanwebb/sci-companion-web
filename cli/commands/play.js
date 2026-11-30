// Running a game headless: `run` plays the game on the interpreter in src/lib/engine for a stretch of game
// time, feeding it scripted input, and reports what happened (screenshots, save states, sound, where it
// stopped). The game folder is only read; files the game itself writes go to --saves.
// See cli/registry.js for defineCommand() and src/lib/engine/scripted-run.js for the input script.

import { readFile, readdir, mkdir, rm } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { defineCommand } from '../registry.js';
import { CliError, UsageError } from '../errors.js';
import { writeFileAtomic, readInput } from '../game-io.js';
import { Engine, EngineStatus } from '../../src/lib/engine/engine.js';
import { Debugger } from '../../src/lib/engine/debugger.js';
import { parseInputScript, runScripted } from '../../src/lib/engine/scripted-run.js';
import { encodeSnapshot, decodeSnapshot } from '../../src/lib/engine/snapshot-codec.js';
import { BufferOutput } from '../../src/lib/engine/sound/output.js';
import { SOUND_DRIVERS } from '../../src/lib/engine/sound/index.js';
import { encodeRGBAPNG } from '../../src/lib/image/png.js';
import { encodeWav, floatToInt16 } from '../../src/lib/audio/wav.js';

const GROUP = 'Run';

async function readSaves(dir) {
  const files = new Map();
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return files;
  }
  for (const name of names) {
    try {
      files.set(name, new Uint8Array(await readFile(join(dir, name))));
    } catch {
      // a sub-folder or unreadable file: not a game file
    }
  }
  return files;
}

/** The screen as a PNG, enlarged `scale` times with square pixels. */
async function screenshot(engine, scale) {
  const { width, height } = engine.frame();
  const rgba = engine.frameRGBA();
  if (scale === 1) return encodeRGBAPNG({ width, height, data: rgba });
  const out = new Uint8ClampedArray(width * scale * height * scale * 4);
  for (let y = 0; y < height * scale; y++) {
    for (let x = 0; x < width * scale; x++) {
      const s = (Math.floor(y / scale) * width + Math.floor(x / scale)) * 4;
      out.set(rgba.subarray(s, s + 4), (y * width * scale + x) * 4);
    }
  }
  return encodeRGBAPNG({ width: width * scale, height: height * scale, data: out });
}

function parseBreak(spec, engine, dbg) {
  const kernel = /^kernel:(\w+)$/i.exec(spec);
  if (kernel) {
    if (!engine.state.vm.kernelTable.some((e) => e.name === kernel[1])) throw new UsageError(`--break ${spec}: this game has no kernel function ${kernel[1]}`);
    engine.setKernelBreak(kernel[1]);
    return;
  }
  const selector = /^selector:(\S+)$/i.exec(spec);
  if (selector) {
    try {
      engine.setSelectorBreak(selector[1]);
    } catch (e) {
      throw new UsageError(`--break ${spec}: ${e.message}`);
    }
    return;
  }
  const at = /^(\d+):(\$?[0-9a-f]+)$/i.exec(spec);
  if (at) {
    engine.setBreakpoint(Number(at[1]), at[2].startsWith('$') ? parseInt(at[2].slice(1), 16) : Number(at[2]));
    return;
  }
  const method = /^(.+)::(\S+)$/.exec(spec);
  if (method) {
    const where = dbg.findMethod(method[1], method[2]);
    if (!where) throw new UsageError(`--break ${spec}: no object or class "${method[1]}" with a method "${method[2]}" in this game's scripts`);
    engine.setBreakpoint(where.script, where.offset);
    return;
  }
  throw new UsageError(`--break ${spec}: use Object::method, SCRIPT:OFFSET, kernel:Name or selector:name`);
}

function describeBreak(engine, dbg) {
  const stack = dbg.stack();
  const top = stack.find((f) => f.kind !== 'kernel');
  const value = (v) => ({ name: v.name, value: v.signed, ...(v.object ? { object: v.object } : {}), ...(v.string !== undefined ? { string: v.string } : {}) });
  const out = { reason: engine.state.vm.breakReason, stack: stack.map((f) => (f.kind === 'kernel' ? { kernel: f.name } : { title: f.title, script: f.script, offset: f.offset })) };
  if (top) {
    const listing = dbg.listing(top.script, top.offset);
    out.function = listing.function?.name ?? null;
    out.source = dbg.sourceLocation(top.script, top.offset);
    out.listing = listing.lines.map((l) => ({ offset: l.offset, text: l.text, current: l.offset === top.offset }));
    const variables = dbg.variables(top);
    out.parameters = variables.params.map(value);
    out.temporaries = variables.temps.map(value);
    out.object = top.object ? { name: top.objectName, address: top.object } : null;
  }
  return out;
}

function breakText(b) {
  const lines = [`Stopped (${b.reason}) in ${b.function ?? b.stack[0]?.title ?? '?'}`];
  lines.push(`  stack: ${b.stack.map((f) => f.kernel ? `kernel ${f.kernel}` : f.title).join(' < ')}`);
  if (b.source) lines.push(`  source: ${b.source.path}:${b.source.line}`);
  const show = (label, list) => { if (list?.length) lines.push(`  ${label}: ${list.map((v) => `${v.name}=${v.object ?? (v.string !== undefined ? JSON.stringify(v.string) : v.value)}`).join(' ')}`); };
  show('parameters', b.parameters);
  show('temporaries', b.temporaries);
  if (b.listing) {
    const i = Math.max(0, b.listing.findIndex((l) => l.current));
    for (const l of b.listing.slice(Math.max(0, i - 3), i + 8)) lines.push(`  ${l.current ? '>' : ' '} ${l.offset.toString(16).padStart(4, '0')}  ${l.text}`);
  }
  return lines.join('\n');
}

defineCommand({
  name: 'run',
  group: GROUP,
  summary: 'Run the game headless for a while, with scripted input, screenshots and save states',
  usage: 'run [--seconds N] [--do "T ACTION"]... [--input FILE] [--screenshot FILE] [--out DIR] [--saves DIR] [--wav FILE] [--break WHERE]...',
  description: `Plays the game on the built-in interpreter (SCI0 to SCI1.1) for --seconds of game time, as fast as the
machine allows, and reports the state it ended in: status, room number, free heap, warnings, and on a script
error the message and the call stack. The same input always gives the same run.

Input is a script of timed actions, given with --do (repeatable) and/or --input FILE (one action per line):
  T key NAME        press a key: Enter, Escape, ArrowUp, F5, Tab, a ... with ctrl+ / alt+ / shift+ prefixes
  T type TEXT       type TEXT and press Enter          T text TEXT     type TEXT without Enter
  T click X Y       left click at X Y (0-319, 0-199); append "right" or "middle" for the other buttons
  T move X Y        move the mouse
  T shot FILE       write a screenshot (PNG)           T save FILE     write a save state
  T load FILE       continue from a save state         T quit          ask the game to quit
T is game time in seconds; +N means N seconds after the previous action. Files are written to --out.

The game folder is never written to. Saved games and other files the game writes are kept in memory, or in
--saves DIR (read at the start, so a later run finds them). --break stops the run at a breakpoint and prints
the stack, the code and the variables there: Object::method, SCRIPT:OFFSET, kernel:Name or selector:name.`,
  options: {
    seconds: { type: 'number', alias: 's', description: 'Game time to run for', default: 10 },
    do: { type: 'string', multiple: true, placeholder: 'action', description: 'A timed action, e.g. "3 key Enter" or "5 type look" (may be repeated)' },
    input: { type: 'string', alias: 'i', placeholder: 'file', description: 'A file of timed actions, one per line' },
    screenshot: { type: 'string', placeholder: 'file', description: 'Write the screen at the end of the run as a PNG' },
    scale: { type: 'number', description: 'Enlarge screenshots this many times (1-8)', default: 1 },
    out: { type: 'string', alias: 'o', placeholder: 'dir', description: 'Folder for screenshots and save states named by actions', default: '.' },
    saves: { type: 'string', placeholder: 'dir', description: 'Folder for the files the game writes (saved games...); kept between runs' },
    state: { type: 'string', placeholder: 'file', description: 'Start from a save state instead of the beginning' },
    'save-state': { type: 'string', placeholder: 'file', description: 'Write a save state at the end of the run' },
    wav: { type: 'string', placeholder: 'file', description: 'Record the sound of the run as a WAV file' },
    driver: { type: 'string', description: `Music device: ${SOUND_DRIVERS.join(', ')}`, default: 'adlib' },
    break: { type: 'string', multiple: true, placeholder: 'where', description: 'Stop at Object::method, SCRIPT:OFFSET, kernel:Name or selector:name (may be repeated)' },
    seed: { type: 'number', description: 'Random number seed (a run is repeatable for a given seed)' },
  },
  game: 'read',
  examples: [
    'run --seconds 20 --screenshot title.png',
    'run -s 60 --do "12 key Enter" --do "+30 type look around" --do "+3 shot look.png" --out shots',
    'run -s 30 --input walkthrough.txt --saves saves --save-state end.state',
    'run --state end.state -s 5 --break "Rm::init" --json',
    'run -s 45 --wav intro.wav --driver adlib',
  ],
  async run(ctx) {
    const { opts, game } = ctx;
    if (!(opts.seconds >= 0) || opts.seconds > 36000) throw new UsageError('--seconds must be between 0 and 36000');
    if (!SOUND_DRIVERS.includes(opts.driver)) throw new UsageError(`--driver must be one of ${SOUND_DRIVERS.join(', ')}`);
    const scale = Math.round(opts.scale);
    if (!(scale >= 1 && scale <= 8)) throw new UsageError('--scale must be between 1 and 8');
    const dryRun = !!opts.dryRun;
    const outDir = resolve(opts.out);
    const outPath = (name) => (isAbsolute(name) ? name : join(outDir, name));
    const written = [];
    const write = async (path, bytes) => {
      if (!dryRun) {
        await mkdir(resolve(path, '..'), { recursive: true });
        await writeFileAtomic(path, bytes);
      }
      written.push(path);
    };

    let actions = [];
    try {
      if (opts.input) actions = parseInputScript(Buffer.from(await readInput(opts.input)).toString('utf8'));
      if (opts.do?.length) actions = [...actions, ...parseInputScript(opts.do.join('\n'))].sort((a, b) => a.time - b.time);
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw new UsageError(e.message);
    }

    const savesDir = opts.saves ? resolve(opts.saves) : null;
    const savedFiles = savesDir ? await readSaves(savesDir) : new Map();
    const pending = [];
    const audio = opts.wav ? new BufferOutput({ sampleRate: 44100, keep: true }) : null;
    const warnings = [];
    let engine;
    try {
      engine = new Engine(game, {
        savedFiles,
        seed: opts.seed,
        audio: { driver: opts.driver, output: audio },
        onWarn: (message) => warnings.push(message),
        onFileChange: (name, bytes) => {
          if (!savesDir) return;
          const path = join(savesDir, name);
          written.push(path);
          if (!dryRun) pending.push(bytes ? mkdir(savesDir, { recursive: true }).then(() => writeFileAtomic(path, bytes)) : rm(path, { force: true }));
        },
      });
    } catch (e) {
      throw new CliError(`This game cannot be run: ${e.message}`, { code: 'unsupported' });
    }
    const dbg = new Debugger(engine);
    for (const spec of opts.break ?? []) parseBreak(spec, engine, dbg);
    let stopped = null;
    engine.on('break', () => { stopped = describeBreak(engine, dbg); });

    const loadState = async (file) => {
      let snapshot;
      try {
        snapshot = decodeSnapshot(await readInput(file));
        engine.loadSnapshot(snapshot);
      } catch (e) {
        if (e instanceof CliError) throw e;
        throw new CliError(`Can't use ${file} as a save state: ${e.message}`, { code: 'bad-input' });
      }
    };
    const saveState = async (path) => write(path, encodeSnapshot(await engine.requestSnapshot()));

    engine.start();
    if (opts.state) await loadState(opts.state);
    ctx.log(`Running ${engine.gameId} (${engine.versionName}) for ${opts.seconds} s of game time`);
    const result = await runScripted(engine, {
      seconds: opts.seconds,
      actions,
      async onAction(action) {
        if (action.action === 'shot') await write(outPath(action.args[0]), await screenshot(engine, scale));
        else if (action.action === 'save') await saveState(outPath(action.args[0]));
        else if (action.action === 'load') await loadState(outPath(action.args[0]));
      },
    });

    if (opts.screenshot) await write(resolve(opts.screenshot), await screenshot(engine, scale));
    if (opts.saveState && engine.status !== EngineStatus.Error) {
      if (engine.canSnapshot) await saveState(resolve(opts.saveState));
      else ctx.log('No save state written: the game stopped inside a kernel call');
    }
    if (audio) await write(resolve(opts.wav), encodeWav({ frequency: 44100, bitsPerSample: 16, samples: floatToInt16(audio.take()) }));
    engine.state.closeFiles?.();
    await Promise.all(pending);

    const s = engine.state;
    const data = {
      game: engine.gameId,
      interpreter: engine.versionName,
      status: engine.status,
      seconds: Math.round(result.seconds * 1000) / 1000,
      actions: result.performed,
      room: s.currentRoomNumber(),
      freeHeap: s.heap.totalFree(),
      instructions: s.vm.instructions,
      warnings,
      files: [...new Set(written)],
    };
    if (engine.error) data.error = { message: engine.error.message, where: dbg.where() };
    if (stopped) data.break = stopped;
    dbg.dispose();
    engine.dispose();

    const lines = [`${data.game} (${data.interpreter}): ${data.status} after ${data.seconds} s, room ${data.room}, ${data.freeHeap} bytes of heap free`];
    if (data.error) lines.push(`Error: ${data.error.message}`, `  at ${data.error.where}`);
    if (stopped) lines.push(breakText(stopped));
    for (const w of warnings.slice(0, 10)) lines.push(`warning: ${w}`);
    if (warnings.length > 10) lines.push(`(${warnings.length - 10} more warnings)`);
    for (const f of data.files) lines.push(`${dryRun ? 'would write' : 'wrote'} ${f}`);
    return { data, text: lines.join('\n'), ok: data.status !== EngineStatus.Error };
  },
});
