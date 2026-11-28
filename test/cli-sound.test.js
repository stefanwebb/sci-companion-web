import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tempGame, runCli } from './cli-helpers.js';
import { decodeWav, encodeWav } from '../src/lib/audio/wav.js';
import { parseClipRef, formatClipRef, clipFileName } from '../src/lib/project/audio-clips.js';

const run = async (g, ...args) => runCli([...args, '-g', g.dir, '--json']);

test('cli sound: info on both templates', async () => {
  for (const which of ['sci0', 'sci11']) {
    const g = tempGame(which);
    try {
      const list = await run(g, 'list', 'sound');
      const number = list.json.data[0].number;
      const info = await run(g, 'sound', 'info', String(number));
      assert.equal(info.code, 0, info.stdout);
      const d = info.json.data;
      assert.equal(d.resource, `sound:${number}`);
      assert.equal(d.format, which === 'sci0' ? 'SCI0' : 'SCI1');
      assert.ok(d.channels.length > 0);
      assert.ok(d.devices.some((dev) => dev.channels.length));
      assert.equal(d.ticksPerSecond, 60);
      assert.ok(Array.isArray(d.cues));
      const text = await runCli(['sound', 'info', `sound:${number}`, '-g', g.dir]);
      assert.match(text.stdout, /Devices \(channel ids each device plays\)/);
      const notSound = await run(g, 'sound', 'info', 'view:0');
      assert.equal(notSound.code, 2);
    } finally {
      g.cleanup();
    }
  }
});

test('cli sound: loop point, cues, channels and the digital sample', async () => {
  const g = tempGame('sci11');
  try {
    const info = async () => (await run(g, 'sound', 'info', '1000')).json.data;
    let r = await run(g, 'sound', 'set-loop', '1000', '10');
    assert.equal(r.code, 0, r.stdout);
    assert.equal((await info()).loopPoint, 10);
    r = await run(g, 'sound', 'set-loop', '1000', 'none');
    assert.equal((await info()).loopPoint, null);

    r = await run(g, 'sound', 'cue', 'add', '1000', '--tick', '5', '--value', '3');
    assert.equal(r.code, 0, r.stdout);
    let d = await info();
    const cue = d.cues.find((c) => c.tick === 5);
    assert.equal(cue.value, 3);
    r = await run(g, 'sound', 'cue', 'set', '1000', String(cue.index), '--tick', '0.25s', '--cumulative');
    assert.equal(r.code, 0, r.stdout);
    d = await info();
    const moved = d.cues.find((c) => c.tick === 15);
    assert.ok(moved && moved.cumulative && moved.value === 3, JSON.stringify(d.cues));
    r = await run(g, 'sound', 'cue', 'delete', '1000', String(moved.index));
    assert.ok(!(await info()).cues.some((c) => c.tick === 15));
    assert.equal((await run(g, 'sound', 'cue', 'delete', '1000', '99')).code, 2);

    r = await run(g, 'sound', 'channel', 'off', '1000', '0', '--device', 'tandy');
    assert.equal(r.code, 0, r.stdout);
    assert.ok(!(await info()).devices.find((x) => x.device === 'tandy').channels.includes(0));
    r = await run(g, 'sound', 'channel', 'on', '1000', 'all', '-d', 'amiga');
    assert.ok((await info()).devices.find((x) => x.device === 'amiga').channels.includes(0));
    assert.equal((await run(g, 'sound', 'channel', 'on', '1000', '0')).code, 2, 'needs --device');
    assert.equal((await run(g, 'sound', 'channel', 'on', '1000', '0', '-d', 'casio')).code, 2);

    r = await run(g, 'sound', 'channel', 'set', '1000', '0', '--program', '12', '--volume', '90', '--pan', '20', '--voices', '3');
    assert.equal(r.code, 0, r.stdout);
    d = await info();
    assert.deepEqual([d.channels[0].program, d.channels[0].volume, d.channels[0].pan, d.channels[0].voices], [12, 90, 20, 3]);

    // Digital sample: import, export through `extract --format wav`, remove.
    const samples = Uint8Array.from({ length: 4000 }, (_, i) => 128 + Math.round(50 * Math.sin(i / 9)));
    const wavPath = join(g.root, 'sample.wav');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(wavPath, encodeWav({ frequency: 11025, bitsPerSample: 8, stereo: false, samples }));
    r = await run(g, 'sound', 'sample', 'import', '1000', wavPath);
    assert.equal(r.code, 0, r.stdout);
    assert.equal((await info()).digital.frequency, 11025);
    const out = join(g.root, 'out');
    r = await run(g, 'extract', 'sound:1000', '--format', 'wav', '--out', out);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(decodeWav(readFileSync(join(out, 'sound.1000.wav'))).samples, samples);
    r = await run(g, 'sound', 'sample', 'remove', '1000');
    assert.equal((await info()).digital, null);

    const channelCount = (await info()).channels.length;
    r = await run(g, 'sound', 'channel', 'delete', '1000', '0');
    assert.equal(r.code, 0, r.stdout);
    assert.equal((await info()).channels.length, channelCount - 1);
    assert.equal((await run(g, 'validate', 'sound')).code, 0);
  } finally {
    g.cleanup();
  }
});

test('cli sound: MIDI through extract / import', async () => {
  for (const which of ['sci0', 'sci11']) {
    const g = tempGame(which);
    try {
      const out = join(g.root, 'out');
      const ex = await run(g, 'extract', 'sound', '--out', out);
      assert.equal(ex.code, 0, ex.stdout);
      const file = ex.json.data.files[0].path;
      assert.match(file, /sound\.\d{3,}\.mid$/);
      const im = await run(g, 'import', file, '--as', 'sound:20', '--devices', 'adlib,gm');
      assert.equal(im.code, 0, im.stdout);
      assert.equal(im.json.data.imported[0].format, 'mid');
      const info = await run(g, 'sound', 'info', '20');
      const used = info.json.data.devices.filter((d) => d.channels.length).map((d) => d.device).sort();
      // SCI0 sounds play every channel on every device; SCI1 ones only on the devices asked for.
      if (which === 'sci11') assert.deepEqual(used, ['adlib', 'gm']);
      else assert.ok(used.includes('adlib') && used.includes('gm'));
      const formats = await run(g, 'formats', 'sound');
      assert.ok(formats.json.data[0].export.some((f) => f.format === 'mid' && f.default));
    } finally {
      g.cleanup();
    }
  }
});

test('cli audio: clip notation', () => {
  assert.deepEqual(parseClipRef('42'), { kind: 'sfx', number: 42, base36: null });
  const speech = { kind: 'speech', number: 110, base36: { noun: 2, verb: 1, cond: 0, seq: 1 } };
  assert.deepEqual(parseClipRef('110:2,1,0,1'), speech);
  assert.deepEqual(parseClipRef('2,1,0,1@110'), speech);
  assert.deepEqual(parseClipRef('@0320201.001'), speech);
  assert.deepEqual(parseClipRef('out/speech.110.2-1-0-1.wav'), speech);
  assert.deepEqual(parseClipRef('sfx.042.wav'), { kind: 'sfx', number: 42, base36: null });
  assert.deepEqual(parseClipRef('audio:7'), { kind: 'resource', number: 7, base36: null });
  assert.equal(formatClipRef(speech), '110:2,1,0,1');
  assert.equal(clipFileName(speech), 'speech.110.2-1-0-1.wav');
  assert.equal(clipFileName({ number: 5, base36: null, volume: 'resource.sfx' }), 'sfx.005.wav');
  assert.throws(() => parseClipRef('110:2,1'), /Can't understand the audio clip/);
  assert.throws(() => parseClipRef('110:2,1,0,0'), /sequence numbers start at 1/);
});

test('cli audio: list, extract, add, replace, delete', async () => {
  const g = tempGame('sci11');
  try {
    const list = async () => (await run(g, 'audio', 'list')).json.data;
    const before = await list();
    assert.deepEqual(before.map((c) => c.clip).sort(), ['1', '110:2,1,0,1']);
    const sfx = before.find((c) => c.clip === '1');
    assert.equal(sfx.kind, 'sfx');
    assert.equal(sfx.volume, 'resource.sfx');
    assert.equal(sfx.rate, 11025);
    assert.equal(sfx.bits, 16);
    assert.ok(sfx.seconds > 4);
    assert.equal(before.find((c) => c.kind === 'speech').sierraName, '@0320201.001');
    assert.equal((await run(g, 'audio', 'list', '--speech')).json.data.length, 1);

    const out = join(g.root, 'wav');
    const ex = await run(g, 'audio', 'extract', '--out', out);
    assert.equal(ex.code, 0, ex.stdout);
    const sfxWav = join(out, 'sfx.001.wav');
    const speechWav = join(out, 'speech.110.2-1-0-1.wav');
    assert.ok(existsSync(sfxWav) && existsSync(speechWav));
    const original = decodeWav(readFileSync(sfxWav));

    // add: by --number, by --as, and from the file name
    let r = await run(g, 'audio', 'add', sfxWav, '--number', '5');
    assert.equal(r.code, 0, r.stdout);
    r = await run(g, 'audio', 'add', speechWav, '--as', '2,1,0,2@110');
    assert.equal(r.code, 0, r.stdout);
    r = await run(g, 'audio', 'add', sfxWav);
    assert.equal(r.code, 1, 'sfx.001.wav names clip 1, which exists');
    assert.equal(r.json.error.code, 'exists');
    assert.deepEqual((await list()).map((c) => c.clip).sort(), ['1', '110:2,1,0,1', '110:2,1,0,2', '5']);

    const ex5 = await run(g, 'audio', 'extract', '5', '--out', join(g.root, 'again'));
    assert.equal(ex5.code, 0, ex5.stdout);
    const copy = decodeWav(readFileSync(join(g.root, 'again', 'sfx.005.wav')));
    assert.equal(copy.frequency, original.frequency);
    assert.deepEqual(copy.samples, original.samples);

    // replace the sound effect with the speech clip
    r = await run(g, 'audio', 'replace', '1', speechWav);
    assert.equal(r.code, 0, r.stdout);
    const replaced = (await list()).find((c) => c.clip === '1');
    assert.equal(replaced.rate, 22050);
    assert.equal((await run(g, 'audio', 'replace', '77', speechWav)).json.error.code, 'not-found');

    // delete
    r = await run(g, 'audio', 'delete', '110:2,1,0,1', '5');
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual((await list()).map((c) => c.clip).sort(), ['1', '110:2,1,0,2']);
    assert.equal((await run(g, 'audio', 'delete', '5')).code, 1);
    assert.equal((await run(g, 'validate')).code, 0);
  } finally {
    g.cleanup();
  }
});

test('cli audio: games without audio volumes', async () => {
  const g = tempGame('sci0');
  try {
    const list = await run(g, 'audio', 'list');
    assert.deepEqual(list.json.data, []);
    const wav = join(g.root, 'x.wav');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(wav, encodeWav({ frequency: 11025, bitsPerSample: 8, stereo: false, samples: new Uint8Array(100).fill(128) }));
    const add = await run(g, 'audio', 'add', wav, '--number', '1');
    assert.equal(add.code, 1);
    assert.equal(add.json.error.code, 'unsupported');
  } finally {
    g.cleanup();
  }
});
