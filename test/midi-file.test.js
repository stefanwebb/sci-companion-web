import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { sciVersion0, sciVersion1_1 } from '../src/lib/core/version.js';
import { readSound, writeSound, getDeviceChannelIds, getTrack, DeviceType, ticksPerSecond, sci0Devices } from '../src/lib/resources/sound.js';
import { importMidi, exportMidi, parseMidiFile, defaultExportDevice } from '../src/lib/audio/midi-file.js';

const isNote = (e) => e.command === 0x90 || e.command === 0x80;
const noteList = (events) => events.filter(isNote).map((e) => `${e.tick}:${e.command}:${e.channel}:${e.data1}:${e.data2}`);

/** Export for a device, import again: every exported channel must come back with the same notes at the same ticks. */
function assertMidiRoundTrip(sound, version, label) {
  const device = defaultExportDevice(sound);
  if (device === null) return false;
  const ids = getDeviceChannelIds(sound, device);
  const midi = exportMidi(sound, { device });
  const back = importMidi(midi, version);
  assert.equal(back.tempo, 120, label);
  assert.equal(back.division, 30, label);
  assert.equal(back.totalTicks, sound.totalTicks, label);
  // Channels sharing a MIDI channel number (rare) are merged by a MIDI file, so compare per number.
  const expected = new Map();
  for (const id of ids) {
    const channel = sound.channels[id];
    for (const e of channel.events) {
      if (e.command === 0xf0) continue;
      if (!expected.has(e.channel)) expected.set(e.channel, []);
      expected.get(e.channel).push(e);
    }
  }
  for (const [number, events] of expected) {
    events.sort((a, b) => a.tick - b.tick);
    const got = back.channels.find((c) => c.number === number);
    assert.ok(got, `${label}: channel ${number} missing after import`);
    assert.deepEqual(noteList(got.events).sort(), noteList(events).sort(), `${label}: notes of channel ${number}`);
  }
  assert.equal(back.loopPoint, expected.has(15) ? sound.loopPoint : null, label);
  return true;
}

test('export -> import keeps notes and timing (templates)', () => {
  for (const which of ['sci0', 'sci11']) {
    const game = loadTemplateGame(which);
    for (const blob of game.list(ResourceType.Sound)) {
      const sound = readSound(blob.data, game.version);
      assert.ok(assertMidiRoundTrip(sound, game.version, `${which} sound ${blob.number}`));
    }
  }
});

test('exported file structure', () => {
  const game = loadTemplateGame('sci0');
  const sound = readSound(game.getData(ResourceType.Sound, 1), game.version);
  const midi = parseMidiFile(exportMidi(sound, { device: DeviceType.RolandMT32 }));
  assert.equal(midi.format, 1);
  assert.equal(midi.division, 30);
  assert.equal(midi.tracks.length, getDeviceChannelIds(sound, DeviceType.RolandMT32).length + 1);
  assert.deepEqual([...midi.tracks[0].events[0].data], [0x07, 0xa1, 0x20]); // 500000 us per quarter = 120 bpm
  assert.ok(midi.tracks.every((t) => t.length === sound.totalTicks));

  // Markers instead of raw control channel events.
  const marked = parseMidiFile(exportMidi(sound, { device: DeviceType.RolandMT32, markers: true }));
  const names = marked.tracks[0].events.filter((e) => e.meta === 7).map((e) => [e.tick, String.fromCharCode(...e.data)]);
  assert.deepEqual(names, [[16, 'loop']]);
  const back = importMidi(exportMidi(sound, { device: DeviceType.RolandMT32, markers: true }), game.version);
  assert.equal(back.loopPoint, 16);
});

// A tiny type 1 file: 480 PPQN, tempo 120 then 60 from the second beat, one note per beat on channel 1,
// a cue marker and a loop marker, a channel 10 note without any setup events.
function makeTestMidi() {
  const chunk = (id, body) => [...Buffer.from(id), (body.length >>> 24) & 255, (body.length >>> 16) & 255, (body.length >>> 8) & 255, body.length & 255, ...body];
  const header = chunk('MThd', [0, 1, 0, 3, 0x01, 0xe0]);
  const conductor = chunk('MTrk', [
    0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20, // 120 bpm
    0x00, 0xff, 0x07, 0x02, 0x2b, 0x35, // cue "+5" at 0
    0x83, 0x60, 0xff, 0x51, 0x03, 0x0f, 0x42, 0x40, // tick 480: 60 bpm
    0x00, 0xff, 0x07, 0x04, 0x6c, 0x6f, 0x6f, 0x70, // "loop" at 480
    0x00, 0xff, 0x2f, 0x00,
  ]);
  const melody = chunk('MTrk', [
    0x00, 0xb0, 0x07, 0x50, // volume 80
    0x00, 0xc0, 0x13, // program 19
    0x00, 0x90, 0x3c, 0x64, // note on at 0
    0x83, 0x60, 0x3c, 0x00, // running status note off at 480
    0x00, 0x3e, 0x64, // note on at 480
    0x83, 0x60, 0x80, 0x3e, 0x40, // note off at 960
    0x00, 0xff, 0x2f, 0x00,
  ]);
  const drums = chunk('MTrk', [
    0x87, 0x40, 0x99, 0x24, 0x7f, // tick 960: kick
    0x3c, 0x89, 0x24, 0x00, // 60 ticks later off
    0x00, 0xf0, 0x03, 0x41, 0x10, 0xf7, // sysex (ignored)
    0x00, 0xff, 0x2f, 0x00,
  ]);
  return Uint8Array.from([...header, ...conductor, ...melody, ...drums]);
}

test('import: tempo map, preamble, markers, devices (SCI1)', () => {
  const sound = importMidi(makeTestMidi(), sciVersion1_1);
  assert.equal(sound.canSetTempo, true);
  assert.equal(sound.division, 480);
  assert.equal(sound.tempo, 120, 'the fastest tempo in the file');
  assert.equal(ticksPerSecond(sound), 960);
  const melody = sound.channels.find((c) => c.number === 0);
  // First beat at 120 bpm = 480 ticks; the second beat is at 60 bpm, i.e. twice as long in 120 bpm ticks.
  assert.deepEqual(melody.events.map((e) => [e.tick, e.command, e.data1, e.data2]), [
    [0, 0xc0, 19, 0], [0, 0xb0, 7, 80], [0, 0xb0, 10, 64],
    [0, 0x90, 60, 100], [480, 0x90, 60, 0], [480, 0x90, 62, 100], [1440, 0x80, 62, 64],
  ]);
  const drums = sound.channels.find((c) => c.number === 9);
  assert.deepEqual(drums.events.map((e) => [e.tick, e.command, e.data1, e.data2]), [
    [0, 0xc0, 0, 0], [0, 0xb0, 7, 127], [0, 0xb0, 10, 64], [1440, 0x90, 36, 127], [1560, 0x80, 36, 0],
  ]);
  assert.equal(drums.flags, 2);
  assert.equal(sound.loopPoint, 480);
  assert.deepEqual(sound.cues, [{ tick: 0, value: 0, cumulative: false }, { tick: 0, value: 5, cumulative: true }]);
  assert.deepEqual(sound.tracks.map((t) => t.type), [DeviceType.SCI1_Adlib, DeviceType.SCI1_GM, DeviceType.SCI1_RolandGM]);
  const control = sound.channels.find((c) => c.number === 15);
  for (const track of sound.tracks) assert.deepEqual([...track.channelIds].sort(), [melody.id, drums.id, control.id].sort());

  // Saving re-times to 60 ticks per second: 480 file ticks at 120 bpm = half a second = 30 ticks.
  const saved = readSound(writeSound(sound, sciVersion1_1), sciVersion1_1);
  assert.equal(saved.loopPoint, 30);
  assert.deepEqual(saved.channels.find((c) => c.number === 0).events.filter(isNote).map((e) => e.tick), [0, 30, 30, 90]);
  assert.equal(saved.totalTicks, 98);

  const custom = importMidi(makeTestMidi(), sciVersion1_1, { devices: [DeviceType.SCI1_PCSpeaker] });
  assert.deepEqual(custom.tracks.map((t) => t.type), [DeviceType.SCI1_PCSpeaker]);
});

test('import for SCI0 enables every device', () => {
  const sound = importMidi(makeTestMidi(), sciVersion0);
  assert.deepEqual(sound.tracks.map((t) => t.type).sort((a, b) => a - b), sci0Devices.map((d) => d.type));
  const melody = sound.channels.find((c) => c.number === 0);
  assert.ok(getTrack(sound, DeviceType.Adlib).channelIds.includes(melody.id));
  const saved = readSound(writeSound(sound, sciVersion0), sciVersion0);
  assert.equal(saved.loopPoint, 30);
  assert.equal(saved.channels.find((c) => c.number === 9).events.filter(isNote).length, 2);
});

test('rejects things that are not usable MIDI files', () => {
  assert.throws(() => importMidi(Uint8Array.from([1, 2, 3]), sciVersion0), /Not a MIDI file/);
  const type2 = makeTestMidi();
  type2[9] = 2;
  assert.throws(() => importMidi(type2, sciVersion0), /type 0 and type 1/);
  const smpte = makeTestMidi();
  smpte[12] = 0xe7;
  assert.throws(() => importMidi(smpte, sciVersion0), /SMPTE/);
});

test('extra games: MIDI export -> import keeps notes and timing', { skip: listExtraGameFolders().length === 0 }, () => {
  let total = 0;
  for (const folder of listExtraGameFolders()) {
    const game = new Game(readFolder(folder));
    for (const blob of game.list(ResourceType.Sound)) {
      let data;
      try { data = blob.data; } catch { continue; }
      const sound = readSound(data, game.version);
      if (assertMidiRoundTrip(sound, { ...game.version, SoundFormat: sound.format }, `${folder} sound ${blob.number}`)) total++;
    }
  }
  assert.ok(total > 0);
});
