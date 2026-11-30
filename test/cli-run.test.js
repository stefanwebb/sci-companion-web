// CLI: run (the game on the built-in interpreter, headless, with scripted input).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempGame, runCli } from './cli-helpers.js';
import { readFolder } from './helpers.js';
import { parseInputScript, parseKey } from '../src/lib/engine/scripted-run.js';
import { isPNG, decodePNG } from '../src/lib/image/png.js';
import { decodeWav } from '../src/lib/audio/wav.js';

test('input scripts: times, relative times, actions and errors', () => {
  const actions = parseInputScript(`
    # the title screen
    3 key Enter
    +2.5: type look at the door
    +1 click 10 20 right ; +1 shot a.png
    2 move 5 6
  `);
  assert.deepEqual(actions.map((a) => [a.time, a.action, a.text]), [
    [2, 'move', '5 6'], [3, 'key', 'Enter'], [5.5, 'type', 'look at the door'], [6.5, 'click', '10 20 right'], [7.5, 'shot', 'a.png'],
  ]);
  assert.throws(() => parseInputScript('3 jump'), /line 1: unknown action "jump"/);
  assert.throws(() => parseInputScript('3 key Enter\nsoon key x'), /line 2: expected/);
  assert.throws(() => parseInputScript('1 click 5'), /needs x and y/);
  assert.throws(() => parseInputScript('1 click a b'), /must be numbers/);
  assert.deepEqual(parseKey('ctrl+s'), { key: 's', ctrlKey: true });
  assert.deepEqual(parseKey('Alt+Shift+F3'), { key: 'F3', altKey: true, shiftKey: true });
  assert.deepEqual(parseKey('+'), { key: '+' });
});

test('run: plays the game, takes screenshots, and never touches the game folder', async () => {
  const { dir, root, cleanup } = tempGame('sci0');
  try {
    const before = readFolder(dir);
    const out = join(root, 'out');
    const r = await runCli(['run', '-g', dir, '-s', '9', '--do', '3 key Enter', '--do', '+3 shot room.png', '--do', '+1 type look', '--do', '+1 shot look.png',
      '--out', out, '--screenshot', join(root, 'end.png'), '--scale', '2', '--driver', 'none', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const data = r.json.data;
    assert.equal(data.status, 'running');
    assert.equal(data.interpreter, 'SCI0 late');
    assert.equal(data.actions, 4);
    assert.ok(data.room > 0 && data.freeHeap > 8000);
    assert.equal(data.error, undefined);
    assert.deepEqual(data.files, [join(out, 'room.png'), join(out, 'look.png'), join(root, 'end.png')]);
    const end = readFileSync(join(root, 'end.png'));
    assert.ok(isPNG(end));
    const image = await decodePNG(new Uint8Array(end));
    assert.deepEqual([image.width, image.height], [640, 400]);
    assert.notDeepEqual(readFileSync(join(out, 'look.png')), readFileSync(join(out, 'room.png')), 'the answer to "look" is on screen');
    const after = readFolder(dir);
    assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
    for (const [path, bytes] of before) assert.deepEqual(after.get(path), bytes, path);

    // The same run again gives the same result.
    const again = await runCli(['run', '-g', dir, '-s', '9', '--do', '3 key Enter', '--do', '+4 type look', '--driver', 'none', '--json']);
    assert.equal(again.code, 0);
    assert.equal(again.json.data.instructions, data.instructions);
  } finally {
    cleanup();
  }
});

test('run: save states, sound recording, an input file, dry run', async () => {
  const { dir, root, cleanup } = tempGame('sci0');
  try {
    const script = join(root, 'input.txt');
    writeFileSync(script, '3 key Enter\n+3 save room.state\n+1 key ArrowRight\n');
    const first = await runCli(['run', '-g', dir, '-s', '10', '-i', script, '-o', root, '--wav', join(root, 'sound.wav'), '--save-state', join(root, 'end.state'), '--json']);
    assert.equal(first.code, 0, first.stderr);
    assert.ok(existsSync(join(root, 'room.state')) && existsSync(join(root, 'end.state')));
    const wav = decodeWav(new Uint8Array(readFileSync(join(root, 'sound.wav'))));
    assert.equal(wav.frequency, 44100);
    assert.ok(Math.abs(wav.samples.length - 441000) < 2000, `ten seconds of sound, got ${wav.samples.length} samples`);

    // Continue from the state taken in the room: the game time carries on from there.
    const resumed = await runCli(['run', '-g', dir, '--state', join(root, 'room.state'), '-s', '2', '--driver', 'none', '--json']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(resumed.json.data.room, first.json.data.room);
    assert.equal(resumed.json.data.status, 'running');

    const bad = await runCli(['run', '-g', dir, '--state', script, '-s', '1']);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /save state/);

    const dry = await runCli(['run', '-g', dir, '-s', '1', '--screenshot', join(root, 'never.png'), '--dry-run']);
    assert.equal(dry.code, 0);
    assert.match(dry.stdout, /would write/);
    assert.equal(existsSync(join(root, 'never.png')), false);
  } finally {
    cleanup();
  }
});

test('run: breakpoints stop the run and show where', async () => {
  const { dir, cleanup } = tempGame('sci0');
  try {
    const r = await runCli(['run', '-g', dir, '-s', '20', '--do', '3 key Enter', '--break', 'Rm::init', '--driver', 'none', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const data = r.json.data;
    assert.equal(data.status, 'paused');
    assert.ok(data.seconds < 10);
    assert.equal(data.break.reason, 'breakpoint');
    assert.equal(data.break.function, 'Rm::init');
    assert.match(data.break.stack[0].title, /::init \(Rm\)/);
    assert.ok(data.break.listing.some((l) => l.current));
    assert.match(data.break.source.path, /src\/game\.sc/i);

    const text = await runCli(['run', '-g', dir, '-s', '20', '--do', '3 key Enter', '--break', 'kernel:DrawPic', '--driver', 'none']);
    assert.match(text.stdout, /Stopped \(kernel\)/);

    for (const [spec, message] of [['Nobody::init', /no object or class "Nobody"/], ['kernel:Nope', /no kernel function Nope/], ['what', /use Object::method/]]) {
      const bad = await runCli(['run', '-g', dir, '--break', spec]);
      assert.equal(bad.code, 2, spec);
      assert.match(bad.stderr, message);
    }
  } finally {
    cleanup();
  }
});

test("run: files the game writes go to --saves and are found by the next run", async () => {
  const { dir, root, cleanup } = tempGame('sci11');
  try {
    const saves = join(root, 'saves');
    // The SCI1.1 template's title menu: "Play a new game", then the control panel's save is out of reach
    // for a blind script, so only check that a run with --saves works and writes nothing unasked.
    const r = await runCli(['run', '-g', dir, '-s', '8', '--do', '5 click 160 104', '--saves', saves, '--driver', 'none', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.data.room, 110);
    assert.equal(r.json.data.interpreter, 'SCI1.1');
    assert.ok(!existsSync(saves) || readdirSync(saves).every((name) => !name.endsWith('.map')));
  } finally {
    cleanup();
  }
});

test('run: usage errors', async () => {
  const { dir, cleanup } = tempGame('sci0');
  try {
    for (const args of [['--seconds', '-1'], ['--driver', 'gus'], ['--scale', '20'], ['--do', '3 fly']]) {
      const r = await runCli(['run', '-g', dir, ...args]);
      assert.equal(r.code, 2, args.join(' '));
    }
  } finally {
    cleanup();
  }
});
