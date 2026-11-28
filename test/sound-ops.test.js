import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { sciVersion0, sciVersion1_1 } from '../src/lib/core/version.js';
import {
  readSound, writeSound, createSound, createChannel, makeEvent, refreshDerived, DeviceType, Command, Controller,
  isChannelOn, getTrack, validateSound,
} from '../src/lib/resources/sound.js';
import {
  setChannelOn, toggleChannel, setAllChannelsOn, removeChannel, setChannelProperties, setChannelVolume, setChannelPan,
  setChannelInstrument, getChannelSettings, ensureChannelPreamble, setLoopPoint, addCue, deleteCue, setCue, moveCue,
  isMandatoryCue, nextCueValue, setTempo, setDigitalSample, removeDigitalSample, getDigitalSample, defaultDigitalDevices,
} from '../src/lib/resources/sound-ops.js';

const sci0Sound = () => {
  const game = loadTemplateGame('sci0');
  return { sound: readSound(game.getData(ResourceType.Sound, 1), game.version), version: game.version };
};
const sci11Sound = () => {
  const game = loadTemplateGame('sci11');
  return { sound: readSound(game.getData(ResourceType.Sound, 1000), game.version), version: game.version };
};
const reload = (sound, version) => readSound(writeSound(sound, version), version);

test('channel participation per device (SCI0)', () => {
  const { sound, version } = sci0Sound();
  const ch0 = sound.channels.find((c) => c.number === 0).id;
  assert.equal(isChannelOn(sound, DeviceType.Adlib, ch0), false);
  assert.equal(setChannelOn(sound, DeviceType.Adlib, ch0, true), true);
  assert.equal(setChannelOn(sound, DeviceType.Adlib, ch0, true), false, 'already on');
  assert.equal(toggleChannel(sound, DeviceType.PCSpeaker, ch0), true);
  const back = reload(sound, version);
  assert.equal(isChannelOn(back, DeviceType.Adlib, ch0), true);
  assert.equal(isChannelOn(back, DeviceType.PCSpeaker, ch0), false);
  assert.equal(getTrack(back, DeviceType.PCSpeaker), undefined, 'a device without channels has no track');
  // "All channels" for a device that had none; channel 15 never gets play flags in SCI0.
  assert.equal(setAllChannelsOn(sound, DeviceType.Casio, true), true);
  const casio = getTrack(reload(sound, version), DeviceType.Casio);
  assert.equal(casio.channelIds.length, sound.channels.filter((c) => c.number !== 15).length);
  assert.equal(setAllChannelsOn(sound, DeviceType.Casio, false), true);
  assert.throws(() => setChannelOn(sound, 0x0c, ch0, true), /does not exist/);
});

test('channel participation per device (SCI1) and the digital channel', () => {
  const { sound, version } = sci11Sound();
  assert.equal(isChannelOn(sound, DeviceType.SCI1_GM, 0), true);
  assert.equal(toggleChannel(sound, DeviceType.SCI1_GM, 0), true);
  assert.equal(reload(sound, version).tracks.some((t) => t.type === DeviceType.SCI1_GM), false);
  // A device plays one channel per MIDI channel number.
  const twin = createChannel(sound, 1);
  twin.events.push(makeEvent(0, Command.NoteOn, 1, 50, 90), makeEvent(10, Command.NoteOn, 1, 50, 0));
  refreshDerived(sound);
  assert.equal(setChannelOn(sound, DeviceType.SCI1_Adlib, twin.id, true), false);
  assert.equal(setChannelOn(sound, DeviceType.SCI1_GM, twin.id, true), true);
  const back = reload(sound, version);
  assert.deepEqual(getTrack(back, DeviceType.SCI1_GM).channelIds, [1]);
  assert.equal(back.channels[1].events.length, 2);

  // Digital sample: on for the standard devices, written and read back.
  setDigitalSample(sound, { frequency: 8000, data: Uint8Array.from({ length: 100 }, (_, i) => 128 + (i % 16)) });
  assert.ok(defaultDigitalDevices.every((d) => isChannelOn(sound, d, sound.channels.length)));
  const withSample = reload(sound, version);
  assert.equal(withSample.digital.frequency, 8000);
  assert.equal(getDigitalSample(withSample).samples.length, 100);
  assert.ok(getTrack(withSample, DeviceType.SCI1_Unknown08).hasDigital);
  assert.equal(setChannelOn(sound, DeviceType.SCI1_GM, sound.channels.length, false), true);
  assert.equal(getTrack(sound, DeviceType.SCI1_GM).hasDigital, false);
  assert.equal(removeDigitalSample(sound), true);
  assert.equal(reload(sound, version).digital, null);
});

test('loop point', () => {
  for (const { sound, version } of [sci0Sound(), sci11Sound()]) {
    const hadLoop = sound.loopPoint;
    assert.equal(setLoopPoint(sound, 12), true);
    assert.equal(setLoopPoint(sound, 12), false);
    let back = reload(sound, version);
    assert.equal(back.loopPoint, 12);
    // The control channel starts with the three events the interpreter insists on.
    const control = back.channels.find((c) => c.number === 15);
    assert.deepEqual(control.events.slice(0, 3).map((e) => [e.tick, e.command, e.data1, e.data2]), [
      [0, Command.ProgramChange, 0, 0], [0, Command.Control, Controller.Reverb, 127], [0, Command.Control, Controller.Pan, 64],
    ]);
    if (version.SoundFormat === 1) {
      assert.ok(back.tracks.every((t) => t.channelIds.includes(control.id)), 'every SCI1 track carries the control channel');
    }
    assert.equal(setLoopPoint(sound, null), true);
    back = reload(sound, version);
    assert.equal(back.loopPoint, null);
    assert.ok(hadLoop === null || hadLoop === 16);
  }
});

test('cue points: add, edit, move, delete', () => {
  for (const { sound, version } of [sci0Sound(), sci11Sound()]) {
    setLoopPoint(sound, null);
    assert.equal(nextCueValue(sound), 0);
    // The editor's "add" starts with cue 0 at time 0: the mandatory cue.
    let index = addCue(sound, { tick: 0, value: 0, cumulative: false });
    assert.equal(index, 0);
    assert.ok(isMandatoryCue(sound.cues[0]));
    index = setCue(sound, index, { tick: 20, value: 10, cumulative: false });
    assert.deepEqual(sound.cues, [{ tick: 0, value: 0, cumulative: false }, { tick: 20, value: 10, cumulative: false }]);
    assert.equal(index, 1);
    assert.equal(nextCueValue(sound), 20);
    assert.equal(addCue(sound, { tick: 5, value: 2, cumulative: true }), 1);
    assert.equal(moveCue(sound, 1, 22), 2);
    assert.deepEqual(sound.cues.map((c) => [c.tick, c.value, c.cumulative]), [[0, 0, false], [20, 10, false], [22, 2, true]]);
    // Values are clamped: 127 as a program change would be a loop point.
    assert.equal(setCue(sound, 1, { tick: 20, value: 200, cumulative: false }), 1);
    assert.equal(sound.cues[1].value, 126);
    assert.equal(sound.loopPoint, null);

    const back = reload(sound, version);
    assert.deepEqual(back.cues, sound.cues);
    assert.ok(back.totalTicks >= 22);
    assert.deepEqual(validateSound(back), []);

    assert.equal(deleteCue(sound, 2), true);
    assert.equal(deleteCue(sound, 1), true);
    assert.deepEqual(sound.cues, [], 'the mandatory cue goes when nothing needs it');
    assert.equal(deleteCue(sound, 0), false);
    assert.deepEqual(reload(sound, version).cues, []);
  }
});

test('cue events on other channels are consolidated on the control channel', () => {
  const sound = createSound(sciVersion1_1);
  const channel = createChannel(sound, 2);
  channel.events.push(makeEvent(0, Command.NoteOn, 2, 60, 100), makeEvent(10, Command.Control, 2, Controller.Cue, 4), makeEvent(40, Command.NoteOn, 2, 60, 0));
  sound.tracks.push({ type: DeviceType.SCI1_GM, channelIds: [0], hasDigital: false });
  refreshDerived(sound);
  assert.deepEqual(sound.cues, [{ tick: 10, value: 4, cumulative: true }]);
  assert.equal(setCue(sound, 0, { tick: 15, value: 4, cumulative: true }), 1);
  assert.equal(sound.channels[0].events.length, 2);
  const control = sound.channels.find((c) => c.number === 15);
  assert.ok(control.events.some((e) => e.tick === 15 && e.data1 === Controller.Cue));
  assert.deepEqual(sound.tracks[0].channelIds, [0, control.id]);
});

test('channel volume / pan / instrument and preamble', () => {
  const { sound, version } = sci11Sound();
  assert.deepEqual(getChannelSettings(sound, 0), { program: 9, volume: 127, pan: 64 });
  assert.equal(setChannelVolume(sound, 0, 90), true);
  assert.equal(setChannelVolume(sound, 0, 90), false);
  assert.equal(setChannelPan(sound, 0, 20), true);
  assert.equal(setChannelInstrument(sound, 0, 40), true);
  assert.deepEqual(getChannelSettings(reload(sound, version), 0), { program: 40, volume: 90, pan: 20 });

  const bare = createSound(sciVersion1_1);
  const channel = createChannel(bare, 4);
  channel.events.push(makeEvent(0, Command.NoteOn, 4, 60, 100), makeEvent(5, Command.Control, 4, Controller.Volume, 30), makeEvent(9, Command.NoteOn, 4, 60, 0));
  refreshDerived(bare);
  assert.deepEqual(getChannelSettings(bare, 0), { program: null, volume: null, pan: null });
  setChannelPan(bare, 0, 100);
  setChannelInstrument(bare, 0, 7);
  setChannelVolume(bare, 0, 80);
  assert.deepEqual(channel.events.slice(0, 3).map((e) => [e.tick, e.command, e.data1, e.data2]), [[0, 0xc0, 7, 0], [0, 0xb0, 7, 80], [0, 0xb0, 10, 100]]);

  const imported = { number: 2, events: [makeEvent(3, Command.Control, 2, Controller.Pan, 10), makeEvent(4, Command.ProgramChange, 2, 33), makeEvent(8, Command.NoteOn, 2, 60, 100), makeEvent(9, Command.Control, 2, Controller.Volume, 5)] };
  ensureChannelPreamble(imported);
  assert.deepEqual(imported.events.map((e) => [e.tick, e.command, e.data1, e.data2]), [
    [0, 0xc0, 33, 0], [0, 0xb0, 7, 127], [0, 0xb0, 10, 10], [8, 0x90, 60, 100], [9, 0xb0, 7, 5],
  ]);
});

test('remove channel, channel properties, tempo', () => {
  const { sound, version } = sci0Sound();
  const before = sound.channels.length;
  const victim = sound.channels.find((c) => c.number === 2).id;
  assert.equal(removeChannel(sound, victim), true);
  assert.equal(sound.channels.length, before - 1);
  sound.channels.forEach((c, i) => assert.equal(c.id, i));
  for (const track of sound.tracks) for (const id of track.channelIds) assert.ok(id < sound.channels.length);
  const back = reload(sound, version);
  assert.equal(back.channels.some((c) => c.number === 2), false);

  assert.equal(setChannelProperties(sound, 0, { voices: 3 }), true);
  assert.equal(reload(sound, version).channels[0].voices, 3);
  assert.throws(() => setChannelProperties(sound, 0, { number: 1 }), /already in use/);
  assert.equal(setChannelProperties(sound, 0, { number: 5 }), true);
  assert.ok(sound.channels[0].events.every((e) => e.channel === 5));

  assert.throws(() => setTempo(sound, 100), /imported MIDI/);
  sound.canSetTempo = true;
  assert.equal(setTempo(sound, 100), true);
  assert.equal(sound.tempo, 100);
  assert.equal(setTempo(sound, 100), false);

  const s1 = sci11Sound();
  assert.equal(setChannelProperties(s1.sound, 0, { poly: 3, priority: 2 }), true);
  const again = reload(s1.sound, s1.version);
  assert.deepEqual([again.channels[0].poly, again.channels[0].priority], [3, 2]);
});

test('SCI0 digital sample ops', () => {
  const sound = createSound(sciVersion0);
  const channel = createChannel(sound, 0);
  channel.endTick = undefined;
  channel.events.push(makeEvent(0, Command.NoteOn, 0, 60, 100), makeEvent(30, Command.NoteOn, 0, 60, 0));
  sound.tracks.push({ type: DeviceType.Adlib, channelIds: [0], hasDigital: false });
  refreshDerived(sound);
  setDigitalSample(sound, { frequency: 11025, data: Uint8Array.from([1, 2, 3, 4, 5]) });
  const back = reload(sound, sciVersion0);
  assert.equal(back.digitalFlag, 2);
  assert.deepEqual([...getDigitalSample(back).samples], [1, 2, 3, 4, 5]);
  assert.equal(getDigitalSample(back).frequency, 11025);
  removeDigitalSample(back);
  assert.equal(reload(back, sciVersion0).digital, null);
});
