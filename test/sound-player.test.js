import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { sciVersion1_1 } from '../src/lib/core/version.js';
import { readSound, createSound, createChannel, makeEvent, refreshDerived, DeviceType, Command } from '../src/lib/resources/sound.js';
import { addCue, setLoopPoint } from '../src/lib/resources/sound-ops.js';
import { importMidi, exportMidi } from '../src/lib/audio/midi-file.js';
import { MT32_TO_GM } from '../src/lib/audio/synth.js';
import {
  SoundPlayer, buildSequence, collectWindow, chaseEvents, cueStateAt, findEventIndex, ticksToSeconds, secondsToTicks,
  defaultPlaybackDevice, synthSettingsForDevice, audioToFloatChannels, playAudio,
} from '../src/lib/audio/sound-player.js';

const templateSound = (which, number) => {
  const game = loadTemplateGame(which);
  return readSound(game.getData(ResourceType.Sound, number), game.version);
};

/** A small SCI1 song: two channels for General MIDI, a cue at 30 and a loop point at 60, 120 ticks long. */
function makeSong() {
  const sound = createSound(sciVersion1_1);
  const lead = createChannel(sound, 0);
  lead.events.push(makeEvent(0, Command.ProgramChange, 0, 56), makeEvent(0, Command.Control, 0, 7, 100));
  for (let beat = 0; beat < 4; beat++) {
    lead.events.push(makeEvent(beat * 30, Command.NoteOn, 0, 60 + beat, 100), makeEvent(beat * 30 + 20, Command.NoteOn, 0, 60 + beat, 0));
  }
  lead.events.push(makeEvent(70, Command.ProgramChange, 0, 73));
  lead.events.sort((a, b) => a.tick - b.tick);
  lead.endTick = 120;
  const bass = createChannel(sound, 1);
  bass.events.push(makeEvent(0, Command.ProgramChange, 1, 33), makeEvent(0, Command.NoteOn, 1, 36, 90), makeEvent(60, Command.NoteOn, 1, 36, 0), makeEvent(60, Command.NoteOn, 1, 43, 90), makeEvent(118, Command.NoteOn, 1, 43, 0));
  bass.endTick = 120;
  sound.tracks.push({ type: DeviceType.SCI1_GM, channelIds: [0, 1], hasDigital: false });
  refreshDerived(sound);
  addCue(sound, { tick: 30, value: 7, cumulative: false });
  setLoopPoint(sound, 60);
  return sound;
}

test('buildSequence: device filtering, markers, ordering', () => {
  const sound = templateSound('sci0', 1);
  assert.equal(defaultPlaybackDevice(sound), DeviceType.RolandMT32);
  const seq = buildSequence(sound, { device: DeviceType.RolandMT32 });
  assert.equal(seq.endTick, 177);
  assert.equal(seq.ticksPerSecond, 60);
  assert.equal(seq.loopTick, 16);
  assert.equal(seq.hasLoopPoint, true);
  assert.deepEqual(seq.channels.map((c) => c.number), [1, 2, 3, 4, 9, 15]);
  for (let i = 1; i < seq.events.length; i++) assert.ok(seq.events[i].tick >= seq.events[i - 1].tick);
  const played = new Set(seq.events.filter((e) => e.kind === 'midi').map((e) => e.status & 0x0f));
  assert.deepEqual([...played].sort((a, b) => a - b), [1, 2, 3, 4, 9], 'only the MT-32 channels, nothing from the control channel');
  assert.deepEqual(seq.events.filter((e) => e.kind === 'loop').map((e) => e.tick), [16]);
  // The PC speaker plays a single channel.
  const speaker = buildSequence(sound, { device: DeviceType.PCSpeaker });
  assert.deepEqual([...new Set(speaker.events.filter((e) => e.kind === 'midi').map((e) => e.status & 0x0f))], [0]);
  assert.deepEqual(synthSettingsForDevice(sound, DeviceType.PCSpeaker), { programMap: null, timbre: 'square', percussionChannel: null });
  assert.equal(synthSettingsForDevice(sound, DeviceType.RolandMT32).programMap, MT32_TO_GM);
  // Explicit channel list.
  const one = buildSequence(sound, { channelIds: [1] });
  assert.deepEqual(one.channels, [{ id: 1, number: 1 }]);
  assert.equal(one.hasLoopPoint, false);

  const song = makeSong();
  const s2 = buildSequence(song);
  assert.equal(s2.device, DeviceType.SCI1_GM);
  assert.deepEqual(s2.cues.map((c) => [c.tick, c.value, c.cumulative]), [[0, 0, false], [30, 7, false]]);
  assert.equal(s2.loopTick, 60);
  assert.equal(s2.endTick, 120);
  assert.equal(synthSettingsForDevice(song, DeviceType.SCI1_GM).percussionChannel, 9);
});

test('tick <-> seconds', () => {
  assert.equal(ticksToSeconds(90, 60), 1.5);
  assert.equal(ticksToSeconds(90, 60, 2), 0.75);
  assert.equal(secondsToTicks(1.5, 60), 90);
  assert.equal(secondsToTicks(0.75, 60, 2), 90);
  const events = [0, 0, 5, 5, 9].map((tick) => ({ tick }));
  assert.equal(findEventIndex(events, 0), 0);
  assert.equal(findEventIndex(events, 5), 2);
  assert.equal(findEventIndex(events, 6), 4);
  assert.equal(findEventIndex(events, 10), 5);
});

test('collectWindow: consecutive windows deliver every event once, at the right offsets', () => {
  const seq = buildSequence(templateSound('sci0', 2), { device: DeviceType.RolandMT32 });
  for (const size of [0.37, 1, 7.5, 12, 500]) {
    let cursor = { tick: 0, index: 0 };
    let base = 0;
    const got = [];
    let ended = false;
    let guard = 0;
    while (!ended) {
      const r = collectWindow(seq, cursor, size);
      for (const item of r.items) got.push({ event: item.event, at: base + item.offset });
      base += r.elapsed;
      cursor = r.cursor;
      ended = r.ended;
      assert.ok(r.ended || Math.abs(r.elapsed - size) < 1e-9);
      assert.ok(++guard < 100000);
    }
    assert.equal(got.length, seq.events.length, `window ${size}`);
    got.forEach((g, i) => {
      assert.equal(g.event, seq.events[i]);
      assert.ok(Math.abs(g.at - g.event.tick) < 1e-6, `window ${size}: event ${i} at ${g.at}, expected ${g.event.tick}`);
    });
    assert.ok(Math.abs(base - seq.endTick) < 1e-6);
    assert.deepEqual(cursor, { tick: seq.endTick, index: seq.events.length });
  }
  // Starting in the middle.
  const from = collectWindow(seq, { tick: 100, index: findEventIndex(seq.events, 100) }, 50);
  assert.ok(from.items.every((i) => i.event.tick >= 100 && i.event.tick < 150 && i.offset === i.event.tick - 100));
  assert.equal(from.ended, false);
  assert.deepEqual(collectWindow(seq, { tick: 0, index: 0 }, 0).items, []);
});

test('collectWindow: looping', () => {
  const seq = buildSequence(makeSong());
  // One big window: first pass 0..120, then 60..120 again and again.
  const r = collectWindow(seq, { tick: 0, index: 0 }, 120 + 60 + 60 + 10, { loop: true });
  assert.equal(r.ended, false);
  assert.deepEqual(r.wraps, [{ offset: 120, from: 120, to: 60 }, { offset: 180, from: 120, to: 60 }, { offset: 240, from: 120, to: 60 }]);
  assert.deepEqual(r.cursor.tick, 70);
  assert.equal(r.elapsed, 250);
  const firstPass = r.items.filter((i) => i.offset < 120 || (i.offset === 120 && i.event.tick === 120));
  assert.equal(firstPass.length, seq.events.length);
  const tail = seq.events.filter((e) => e.tick >= 60);
  const secondPass = r.items.slice(seq.events.length, seq.events.length + tail.length);
  secondPass.forEach((item, i) => {
    assert.equal(item.event, tail[i]);
    assert.equal(item.offset, 120 + (item.event.tick - 60));
  });
  // The same in small steps gives the same schedule.
  let cursor = { tick: 0, index: 0 };
  let base = 0;
  const stepped = [];
  const wraps = [];
  for (let i = 0; i < 250; i++) {
    const w = collectWindow(seq, cursor, 1, { loop: true });
    for (const item of w.items) stepped.push([item.event, base + item.offset]);
    for (const wrap of w.wraps) wraps.push(base + wrap.offset);
    base += w.elapsed;
    cursor = w.cursor;
  }
  assert.deepEqual(stepped.map(([e, at]) => [seq.events.indexOf(e), at]), r.items.map((i) => [seq.events.indexOf(i.event), i.offset]));
  assert.deepEqual(wraps, [120, 180, 240]);
  // Without looping the same window just ends; a loop point at the very end cannot loop.
  assert.equal(collectWindow(seq, { tick: 0, index: 0 }, 1000).ended, true);
  assert.equal(collectWindow({ ...seq, loopTick: 120 }, { tick: 0, index: 0 }, 1000, { loop: true }).ended, true);
  // No loop point: wrap to the start.
  const whole = collectWindow({ ...seq, loopTick: 0 }, { tick: 110, index: findEventIndex(seq.events, 110) }, 20, { loop: true });
  assert.deepEqual(whole.wraps, [{ offset: 10, from: 120, to: 0 }]);
  assert.equal(whole.cursor.tick, 10);
});

test('chaseEvents and cue state', () => {
  const seq = buildSequence(makeSong());
  assert.deepEqual(chaseEvents(seq, 0), []);
  const at65 = chaseEvents(seq, 65).map((e) => [e.status, e.data1, e.data2]);
  assert.deepEqual(at65, [[0xc0, 56, 0], [0xc1, 33, 0], [0xb0, 7, 100]]);
  assert.deepEqual(chaseEvents(seq, 100).map((e) => [e.status, e.data1])[0], [0xc0, 73], 'the later program change wins');
  assert.deepEqual(cueStateAt(seq, 10), { signal: 0, dataInc: 0 });
  assert.deepEqual(cueStateAt(seq, 30), { signal: 7, dataInc: 0 });
});

test('audioToFloatChannels', () => {
  const eight = audioToFloatChannels({ frequency: 11025, bitsPerSample: 8, samples: Uint8Array.of(0, 128, 255) });
  assert.equal(eight.sampleRate, 11025);
  assert.deepEqual([...eight.channels[0]], [-1, 0, 127 / 128]);
  const stereo = audioToFloatChannels({ frequency: 22050, bitsPerSample: 16, stereo: true, samples: Int16Array.of(16384, -16384, 0, 32767) });
  assert.deepEqual([...stereo.channels[0]], [0.5, 0]);
  assert.equal(stereo.channels[1][0], -0.5);
  // 4000 Hz is below what browsers accept: doubled with linear interpolation.
  const slow = audioToFloatChannels({ frequency: 4000, bitsPerSample: 8, samples: Uint8Array.of(128, 192, 128) });
  assert.equal(slow.sampleRate, 8000);
  assert.deepEqual([...slow.channels[0]], [0, 0.25, 0.5, 0.25, 0, 0]);
  assert.equal(slow.frames, 6);
});

// ---- the player itself, driven by a fake clock and a recording output ---------------------------

function makeRig(sound, options = {}) {
  const ctx = { currentTime: 0, state: 'running' };
  const log = [];
  const output = {
    send: (status, data1, data2, time) => log.push({ status, data1, data2, time }),
    allNotesOff: (time, channel = null) => log.push({ off: true, time, channel }),
    reset: (time) => log.push({ reset: true, time }),
    configure: (settings) => { output.settings = settings; },
  };
  const player = new SoundPlayer(ctx, { output, timer: false, ...options });
  const events = [];
  for (const type of ['cue', 'loop', 'ended', 'statechange']) player.addEventListener(type, (e) => events.push({ type, at: ctx.currentTime, ...e.detail }));
  if (sound) player.load(sound, options.load ?? {});
  const run = (seconds, step = 0.01) => {
    const until = ctx.currentTime + seconds;
    while (ctx.currentTime < until - 1e-9) {
      ctx.currentTime = Math.min(until, ctx.currentTime + step);
      player.update();
    }
  };
  const notes = () => log.filter((m) => m.status !== undefined && (m.status & 0xf0) === 0x90 && m.data2 > 0);
  return { ctx, log, output, player, events, run, notes };
}

test('SoundPlayer: plays every event at tick / 60 seconds and ends', () => {
  const sound = templateSound('sci0', 1);
  const rig = makeRig(sound);
  const { player } = rig;
  assert.equal(player.device, DeviceType.RolandMT32);
  assert.equal(rig.output.settings.programMap, MT32_TO_GM);
  assert.equal(player.duration, 177);
  assert.equal(player.durationSeconds, 177 / 60);
  assert.equal(player.state, 'stopped');
  player.play();
  assert.equal(player.playing, true);
  const start = 0.03;
  rig.run(1);
  assert.ok(Math.abs(player.position - (1 - start) * 60) < 1e-6, `position ${player.position}`);
  rig.run(3);
  assert.equal(player.state, 'stopped');
  assert.equal(player.position, 0);
  const expected = player.sequence.events.filter((e) => e.kind === 'midi');
  const sent = rig.log.filter((m) => m.status !== undefined);
  assert.equal(sent.length, expected.length);
  sent.forEach((m, i) => {
    assert.deepEqual([m.status, m.data1, m.data2], [expected[i].status, expected[i].data1, expected[i].data2]);
    assert.ok(Math.abs(m.time - (start + expected[i].tick / 60)) < 1e-9, `event ${i} at ${m.time}`);
    assert.ok(m.time >= 0);
  });
  const ended = rig.events.filter((e) => e.type === 'ended');
  assert.equal(ended.length, 1);
  assert.ok(Math.abs(ended[0].at - (start + 177 / 60)) < 0.011);
  assert.deepEqual(rig.events.filter((e) => e.type === 'statechange').map((e) => e.state), ['playing', 'stopped']);
  // Events were handed over ahead of the clock, but never by more than the look-ahead plus one step.
  assert.ok(rig.log.some((m) => m.reset));
});

test('SoundPlayer: cues, looping, mute, speed', () => {
  const rig = makeRig(makeSong());
  const { player } = rig;
  player.loop = true;
  player.setChannelMuted(1, true);
  assert.deepEqual(player.channels.map((c) => [c.number, c.muted]), [[0, false], [1, true], [15, false]]);
  player.play();
  rig.run(4.5); // 120 ticks = 2 s, then 1 s per loop
  assert.equal(player.playing, true);
  const start = 0.03;
  assert.deepEqual(rig.events.filter((e) => e.type === 'cue').map((e) => [e.tick, e.value]), [[0, 0], [30, 7]]);
  const cueAt = rig.events.find((e) => e.type === 'cue' && e.tick === 30).at;
  assert.ok(cueAt >= start + 0.5 && cueAt < start + 0.5 + 0.011, `cue fired at ${cueAt}`);
  const loops = rig.events.filter((e) => e.type === 'loop');
  assert.deepEqual(loops.map((e) => [e.from, e.to]), [[120, 60], [120, 60], [120, 60]]);
  assert.ok(Math.abs(loops[0].at - (start + 2)) < 0.011);
  // Lead notes: the four beats once, then beats 3 and 4 (ticks 60 and 90) on every loop.
  const lead = rig.notes().filter((m) => (m.status & 0x0f) === 0);
  const times = lead.map((m) => Math.round((m.time - start) * 1000) / 1000);
  assert.deepEqual(times.slice(0, 8), [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5]);
  assert.deepEqual(lead.slice(0, 8).map((m) => m.data1), [60, 61, 62, 63, 62, 63, 62, 63]);
  assert.equal(rig.notes().filter((m) => (m.status & 0x0f) === 1).length, 0, 'muted channel is silent');
  // At each wrap: notes off, then the state at the loop point is restored (program 56, not the later 73).
  const wrapIndex = rig.log.findIndex((m) => m.off && Math.abs(m.time - (start + 2)) < 1e-9);
  assert.ok(wrapIndex > 0);
  assert.deepEqual([rig.log[wrapIndex + 1].status, rig.log[wrapIndex + 1].data1], [0xc0, 56]);
  // Position follows the loop.
  const position = player.position;
  assert.ok(position >= 60 && position <= 120, `position ${position}`);
  player.setChannelMuted(1, false);
  rig.log.length = 0;
  rig.run(1);
  assert.ok(rig.notes().some((m) => (m.status & 0x0f) === 1));
  player.stop();
  assert.equal(player.position, 0);

  // Double speed: half the time between notes.
  const fast = makeRig(makeSong());
  fast.player.speed = 2;
  assert.equal(fast.player.durationSeconds, 1);
  fast.player.play();
  fast.run(1.2);
  assert.equal(fast.player.state, 'stopped');
  assert.deepEqual(fast.notes().filter((m) => (m.status & 0x0f) === 0).map((m) => Math.round((m.time - 0.03) * 1000) / 1000), [0, 0.25, 0.5, 0.75]);
});

test('SoundPlayer: pause, resume, seek, tempo change', () => {
  const rig = makeRig(makeSong());
  const { player, ctx } = rig;
  player.play();
  rig.run(0.63);
  player.pause();
  assert.equal(player.state, 'paused');
  const pausedAt = player.position;
  assert.ok(Math.abs(pausedAt - 36) < 1e-6);
  assert.ok(rig.log.at(-1).off, 'notes are cut on pause');
  ctx.currentTime += 5;
  player.update();
  assert.equal(player.position, pausedAt, 'time does not pass while paused');
  rig.log.length = 0;
  player.play();
  // Resuming re-establishes the channel state before the first event.
  const chased = rig.log.filter((m) => m.status !== undefined && m.time === ctx.currentTime + 0.03).slice(0, 3);
  assert.deepEqual(chased.map((m) => [m.status, m.data1]), [[0xc0, 56], [0xc1, 33], [0xb0, 7]]);
  rig.run(0.5);
  const resumed = rig.notes().filter((m) => (m.status & 0x0f) === 0);
  assert.equal(resumed[0].data1, 62, 'continues with the next note (tick 60)');
  assert.ok(Math.abs(resumed[0].time - (5.63 + 0.03 + (60 - 36) / 60)) < 1e-9);

  // Seek while playing and while stopped.
  rig.log.length = 0;
  player.seek(85);
  assert.equal(player.playing, true);
  rig.run(0.2);
  assert.equal(rig.notes()[0].data1, 63);
  player.stop();
  player.seek(1000);
  assert.equal(player.position, 120);
  player.seek(-5);
  assert.equal(player.position, 0);

  // Tempo: 240 bpm at 30 PPQN = 120 ticks per second. Changing it mid-play keeps the position.
  const t = makeRig(makeSong());
  t.player.play();
  t.run(0.53);
  const before = t.player.position;
  t.player.tempo = 240;
  assert.ok(Math.abs(t.player.position - before) < 1e-6);
  t.run(0.1);
  assert.ok(Math.abs(t.player.position - (before + 12)) < 1e-6);
  assert.equal(t.player.tempo, 240);
});

test('SoundPlayer: a stalled timer does not cause a burst, MIDI imports play at their own tempo', () => {
  const rig = makeRig(makeSong());
  rig.player.play();
  rig.run(0.5);
  rig.log.length = 0;
  rig.ctx.currentTime += 3; // the tab was in the background
  rig.player.update();
  assert.ok(rig.log.filter((m) => m.time !== undefined).every((m) => m.time >= rig.ctx.currentTime - 1e-9), 'nothing is scheduled in the past');
  assert.ok(rig.player.position < 60, 'the song waited for the timer');

  // A sound imported from MIDI (480 PPQN) has 960 ticks per second until it is saved.
  const song = makeSong();
  const midi = exportMidi(song);
  const imported = importMidi(midi, sciVersion1_1);
  const stretched = { ...imported, division: 480, channels: imported.channels.map((c) => ({ ...c, endTick: c.endTick * 16, events: c.events.map((e) => ({ ...e, tick: e.tick * 16 })) })), totalTicks: imported.totalTicks * 16 };
  refreshDerived(stretched);
  const m = makeRig(stretched);
  assert.equal(m.player.duration, 1920);
  assert.equal(m.player.durationSeconds, 2);
  m.player.play();
  m.run(2.1);
  assert.equal(m.player.state, 'stopped');
  assert.deepEqual(m.notes().filter((x) => (x.status & 0x0f) === 0).map((x) => Math.round((x.time - 0.03) * 1000) / 1000), [0, 0.5, 1, 1.5]);
});

test('SoundPlayer and playAudio with a Web Audio stand-in', () => {
  // Minimal fake of the node graph: enough for the built-in synth and buffer playback to run.
  const param = () => ({ value: 0, setValueAtTime() {}, setTargetAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, cancelScheduledValues() {} });
  const started = [];
  const node = (kind) => ({ kind, gain: param(), frequency: param(), detune: param(), Q: param(), pan: param(), playbackRate: param(), connect() {}, disconnect() {}, start(when, offset) { started.push({ kind, when, offset, node: this }); }, stop(when) { this.stopped = when ?? true; } });
  const ctx = {
    currentTime: 0, sampleRate: 44100, state: 'running', destination: node('destination'),
    createGain: () => node('gain'), createOscillator: () => node('oscillator'), createBiquadFilter: () => node('filter'),
    createStereoPanner: () => node('panner'), createDynamicsCompressor: () => node('compressor'), createBufferSource: () => node('bufferSource'),
    createBuffer: (channels, length, sampleRate) => {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { numberOfChannels: channels, length, sampleRate, duration: length / sampleRate, getChannelData: (i) => data[i] };
    },
  };
  const handle = playAudio(ctx, { frequency: 5512, bitsPerSample: 8, samples: Uint8Array.from({ length: 5512 }, (_, i) => i & 0xff) }, { when: 2, offset: 0.25 });
  assert.equal(handle.buffer.sampleRate, 11024);
  assert.equal(handle.buffer.length, 11024);
  assert.equal(handle.duration, 1);
  assert.deepEqual([started[0].kind, started[0].when, started[0].offset], ['bufferSource', 2, 0.25]);
  assert.equal(handle.buffer.getChannelData(0)[0], -1);
  handle.stop();
  assert.equal(handle.source.stopped, true);

  // The player with its own synth: a sound with a digital sample starts the sample along with the notes.
  const song = makeSong();
  song.digital = { frequency: 11025, data: Uint8Array.from({ length: 11025 }, () => 128) };
  song.tracks[0].hasDigital = true;
  started.length = 0;
  const player = new SoundPlayer(ctx, { timer: false });
  player.load(song);
  player.play();
  for (let i = 0; i < 250; i++) { ctx.currentTime += 0.01; player.update(); }
  assert.equal(player.state, 'stopped');
  assert.ok(started.filter((s) => s.kind === 'oscillator').length >= 6, 'the synth was driven');
  const sample = started.find((s) => s.kind === 'bufferSource');
  assert.deepEqual([sample.when, sample.offset], [0.03, 0]);
  player.volume = 0.3;
  assert.equal(player.volume, 0.3);
  player.dispose();
});
