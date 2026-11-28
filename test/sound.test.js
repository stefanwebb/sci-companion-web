import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { SoundFormat, sciVersion0, sciVersion1_1 } from '../src/lib/core/version.js';
import {
  readSound, writeSound, detectSoundFormat, createSound, createChannel, makeEvent, refreshDerived,
  DeviceType, Command, getDeviceChannelIds, getDeviceEvents, getChannelMask, isChannelOn, normalizeTempo,
  validateSound, formatSoundLength, getDeviceName, ticksPerSecond,
} from '../src/lib/resources/sound.js';

const hex = (s) => Uint8Array.from(s.trim().split(/\s+/).map((b) => parseInt(b, 16)));

function roundTripAll(game, label) {
  let count = 0;
  for (const blob of game.list(ResourceType.Sound)) {
    let data;
    try { data = blob.data; } catch { continue; } // compression the core cannot handle yet
    const sound = readSound(data, game.version);
    const out = writeSound(sound, game.version);
    assert.deepEqual(Buffer.from(out), Buffer.from(data), `${label} sound ${blob.number} does not round-trip`);
    // The model survives structuredClone (undo) and still writes the same bytes.
    assert.deepEqual(Buffer.from(writeSound(structuredClone(sound), game.version)), Buffer.from(data));
    for (const channel of sound.channels) {
      let last = 0;
      for (const e of channel.events) {
        assert.ok(e.tick >= last, 'events are in time order');
        last = e.tick;
      }
      assert.ok(last <= sound.totalTicks);
    }
    count++;
  }
  return count;
}

test('sci0 template: byte-exact round trip and model', () => {
  const game = loadTemplateGame('sci0');
  assert.equal(roundTripAll(game, 'sci0'), 3);
  const sound = readSound(game.getData(ResourceType.Sound, 1), game.version);
  assert.equal(sound.format, SoundFormat.SCI0);
  assert.equal(sound.sci0Early, false);
  assert.equal(sound.loopPoint, 16);
  assert.equal(sound.totalTicks, 177);
  assert.deepEqual(sound.cues, []);
  assert.equal(sound.tempo, 120);
  assert.equal(ticksPerSecond(sound), 60);
  assert.equal(formatSoundLength(sound), '00:03');
  // One channel object per MIDI channel, ids equal to indices.
  sound.channels.forEach((c, i) => assert.equal(c.id, i));
  assert.deepEqual(sound.channels.map((c) => c.number), [0, 1, 2, 3, 4, 9, 10, 11, 12, 13, 15]);
  // Header: channel 1 (number 1) is played by MT-32, FB-01 and AdLib with one initial voice.
  const ch1 = sound.channels.find((c) => c.number === 1);
  assert.equal(ch1.voices, 1);
  assert.ok(isChannelOn(sound, DeviceType.RolandMT32, ch1.id));
  assert.ok(isChannelOn(sound, DeviceType.Adlib, ch1.id));
  assert.ok(!isChannelOn(sound, DeviceType.PCSpeaker, ch1.id));
  assert.equal(getChannelMask(sound, DeviceType.PCSpeaker), 1 << 0);
  // The MT-32 implicitly gets the rhythm channel (9) and everyone the control channel (15).
  const mt32 = getDeviceChannelIds(sound, DeviceType.RolandMT32).map((id) => sound.channels[id].number);
  assert.ok(mt32.includes(9) && mt32.includes(15));
  assert.ok(!getDeviceChannelIds(sound, DeviceType.RolandMT32, { implicit: false }).map((id) => sound.channels[id].number).includes(15));
  const merged = getDeviceEvents(sound, DeviceType.RolandMT32);
  for (let i = 1; i < merged.length; i++) assert.ok(merged[i].tick >= merged[i - 1].tick);
  assert.ok(merged.some((e) => e.command === Command.NoteOn));
});

test('sci1.1 template: byte-exact round trip and model', () => {
  const game = loadTemplateGame('sci11');
  assert.equal(roundTripAll(game, 'sci11'), 1);
  const sound = readSound(game.getData(ResourceType.Sound, 1000), game.version);
  assert.equal(sound.format, SoundFormat.SCI1);
  assert.equal(sound.priority, null);
  assert.deepEqual(sound.tracks.map((t) => t.type), [0x00, 0x07, 0x0c, 0x09, 0x12, 0x13]);
  assert.equal(sound.channels.length, 1);
  const [channel] = sound.channels;
  assert.deepEqual([channel.number, channel.poly, channel.priority, channel.flags], [1, 1, 0, 0]);
  assert.deepEqual(channel.events.slice(0, 4).map((e) => [e.tick, e.command, e.channel, e.data1, e.data2]), [
    [0, 0xc0, 1, 9, 0],
    [0, 0xb0, 1, 7, 127],
    [0, 0xb0, 1, 10, 64],
    [0, 0x90, 1, 0x54, 0x64],
  ]);
  assert.equal(sound.totalTicks, 23);
  assert.equal(getDeviceName(0x0c, sound), 'Roland MT-32, GM ($0c)');
});

test('hand-made SCI0 sound: cues, loop, delta overflow, running status, sysex', () => {
  const header = '00 ' + '01 01 '.repeat(2) + '00 00 '.repeat(14);
  const stream = [
    '00 c0 05', // program change ch0
    '00 90 3c 40', // note on
    'f8 0a 3c 00', // 250 ticks later, running status note off
    '00 cf 7f', // loop point at 250
    '05 cf 03', // cue 3 at 255
    '00 b1 60 02', // cumulative cue (+2) on channel 1
    '00 f0 41 10 f7', // sysex
    '00 91 40 7f',
    'f8 f8 00 fc', // end 480 ticks later
  ].join(' ');
  const bytes = hex(header + stream);
  const sound = readSound(bytes, sciVersion0);
  assert.equal(sound.loopPoint, 250);
  assert.deepEqual(sound.cues, [{ tick: 255, value: 3, cumulative: false }, { tick: 255, value: 2, cumulative: true }]);
  assert.equal(sound.totalTicks, 735);
  const control = sound.channels.find((c) => c.number === 15);
  assert.ok(control.events.some((e) => e.command === Command.SysEx && e.sysex.length === 3));
  assert.deepEqual(Buffer.from(writeSound(sound, sciVersion0)), Buffer.from(bytes));
  assert.deepEqual(validateSound(sound), ['Sound contains a loop point and at least one cue. Cues won\'t do anything if a loop point is specified.']);
});

test('SCI0 digital sample (flag 2) and early header variant', () => {
  const sampleHeader = new Uint8Array(44);
  sampleHeader[14] = 0x11; sampleHeader[15] = 0x2b; // 11025 Hz
  sampleHeader[32] = 6;
  const pcm = [0x80, 0x90, 0xa0, 0x90, 0x80, 0x70];
  const bytes = Uint8Array.from([2, ...new Array(32).fill(0), 0x00, 0x90, 0x3c, 0x40, 0x10, 0xfc, ...sampleHeader, ...pcm]);
  bytes[2] = 0x04; // channel 0: AdLib
  const sound = readSound(bytes, sciVersion0);
  assert.equal(sound.digital.frequency, 11025);
  assert.deepEqual([...sound.digital.data], pcm);
  assert.deepEqual(Buffer.from(writeSound(sound, sciVersion0)), Buffer.from(bytes));

  // Early SCI0: one header byte per channel (voices << 4 | play flags).
  const early = Uint8Array.from([0, 0x11, 0x21, ...new Array(14).fill(0), 0x00, 0x91, 0x3c, 0x40, 0x08, 0x3c, 0x00, 0x00, 0xfc]);
  const s2 = readSound(early, sciVersion0);
  assert.equal(s2.sci0Early, true);
  assert.deepEqual(s2.tracks.map((t) => [t.type, t.channelIds.map((id) => s2.channels[id].number)]), [[1, [0, 1]]]);
  assert.equal(s2.channels[1].voices, 2);
  assert.deepEqual(Buffer.from(writeSound(s2, sciVersion0)), Buffer.from(early));
});

test('format detection overrides a wrong version trait', () => {
  const sci0 = loadTemplateGame('sci0');
  const sci11 = loadTemplateGame('sci11');
  const a = sci0.getData(ResourceType.Sound, 1);
  const b = sci11.getData(ResourceType.Sound, 1000);
  assert.equal(detectSoundFormat(a, SoundFormat.SCI1), SoundFormat.SCI0);
  assert.equal(detectSoundFormat(b, SoundFormat.SCI0), SoundFormat.SCI1);
  assert.equal(readSound(b, sci0.version).format, SoundFormat.SCI1);
  assert.equal(readSound(a, sci11.version).format, SoundFormat.SCI0);
  assert.equal(readSound(b, sci0.version, { format: SoundFormat.SCI1 }).channels.length, 1);
});

test('new SCI1 sound with a digital sample is laid out like the original editor does', () => {
  const sound = createSound(sciVersion1_1);
  const channel = createChannel(sound, 3);
  channel.events.push(makeEvent(0, Command.ProgramChange, 3, 10), makeEvent(0, Command.NoteOn, 3, 60, 100), makeEvent(30, Command.NoteOn, 3, 60, 0));
  sound.tracks.push({ type: DeviceType.SCI1_GM, channelIds: [0], hasDigital: true });
  sound.digital = { frequency: 11025, data: Uint8Array.from([128, 140, 150, 128]) };
  refreshDerived(sound);
  const bytes = writeSound(sound, sciVersion1_1);
  const back = readSound(bytes, sciVersion1_1);
  assert.equal(back.digital.frequency, 11025);
  assert.deepEqual([...back.digital.data], [128, 140, 150, 128]);
  assert.ok(back.digital.fileOrder >= 0x24, 'digital data is kept away from the start of the resource');
  assert.deepEqual(back.tracks, [{ type: DeviceType.SCI1_GM, channelIds: [0], hasDigital: true }]);
  assert.deepEqual(back.channels[0].events.map((e) => [e.tick, e.command, e.data1, e.data2]), [[0, 0xc0, 10, 0], [0, 0x90, 60, 100], [30, 0x90, 60, 0]]);
  assert.equal(back.totalTicks, 30);
  // Tracks without channels are dropped (SCI1 hangs on them).
  sound.tracks.push({ type: DeviceType.SCI1_Adlib, channelIds: [], hasDigital: false });
  assert.equal(readSound(writeSound(sound, sciVersion1_1), sciVersion1_1).tracks.length, 1);
});

test('normalizeTempo re-times imports to 60 ticks per second', () => {
  const sound = createSound(sciVersion0);
  const channel = createChannel(sound, 0);
  channel.endTick = undefined;
  channel.events.push(makeEvent(0, Command.NoteOn, 0, 60, 100), makeEvent(480, Command.NoteOn, 0, 60, 0));
  sound.division = 480;
  sound.tempo = 60;
  sound.canSetTempo = true;
  sound.totalTicks = 960;
  refreshDerived(sound);
  assert.equal(ticksPerSecond(sound), 480);
  const n = normalizeTempo(sound);
  assert.notEqual(n, sound);
  assert.deepEqual(n.channels[0].events.map((e) => e.tick), [0, 60]); // one beat at 60 bpm = 1 second
  assert.equal(n.totalTicks, 120);
  assert.equal(n.canSetTempo, false);
  assert.equal(sound.channels[0].events[1].tick, 480, 'the original is untouched');
  assert.equal(normalizeTempo(n), n);
  assert.equal(readSound(writeSound(sound, sciVersion0), sciVersion0).totalTicks, 120);
});

test('extra games: every sound resource round-trips byte for byte', { skip: listExtraGameFolders().length === 0 }, () => {
  let total = 0;
  for (const folder of listExtraGameFolders()) {
    const game = new Game(readFolder(folder));
    total += roundTripAll(game, folder);
  }
  assert.ok(total > 0);
});
