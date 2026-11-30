// The engine's sound module: sound resources, the song parser, the playlist (priorities, channel remapping,
// fades, pause, hold, save / restore), kDoSound / kDoAudio / kDoSync, the OPL emulator and the drivers, and
// the outputs. Everything runs on a virtual tick clock against a fake engine state.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { SoundFormat, ResourceMapFormat } from '../src/lib/core/version.js';
import { SciVersion } from '../src/lib/engine/sci-version.js';
import {
  createSound, SoundResource, MidiPlayer_Null, MidiPlayer_AdLib, MidiPlayer_PCJr, MidiPlayer_PCSpeaker, OPL,
  NullOutput, BufferOutput, AudioOutput, SoundMixer, SoundType, SoundStatus, SIGNAL_OFFSET,
} from '../src/lib/engine/sound/index.js';
import { AUDIO_WORKLET_SOURCE } from '../src/lib/engine/sound/output.js';
import { soundKernels } from '../src/lib/engine/kernel/sound.js';

const { kSoundStopped, kSoundInitialized, kSoundPaused, kSoundPlaying } = SoundStatus;

// ---- a fake engine state -----------------------------------------------------------------------

const SELECTORS = ['number', 'loop', 'priority', 'vol', 'state', 'handle', 'signal', 'dataInc', 'nodePtr', 'min', 'sec',
  'frame', 'flags', 'syncCue', 'syncTime'];

/**
 * The part of the engine state the sound module uses: property bags behind readSelector / writeSelector,
 * a resource manager on a template game (plus resources made up by a test), warnings.
 */
function makeState(game, { sciVersion, soundType, resources = new Map(), objects = new Map(), gameId = 'sci-fanmade' }) {
  const sel = {};
  SELECTORS.forEach((n, i) => { sel[n] = i + 1; });
  const key = (t, n) => `${t}:${n}`;
  const s = {
    sciVersion,
    version: game.version,
    gameId,
    warnings: [],
    features: { detectDoSoundType: () => soundType },
    resMan: {
      game,
      find: (t, n) => resources.get(key(t, n)) ?? game.get(t, n)?.data ?? null,
      has: (t, n) => resources.has(key(t, n)) || game.has(t, n),
      list: (t) => game.list(t).map((b) => b.number),
      onChange: () => () => {},
    },
    sel,
    objects,
    readSelector(obj, selNo) { return objects.get(obj)?.[selNo] ?? 0; },
    writeSelector(obj, selNo, v) {
      const o = objects.get(obj);
      if (o && selNo > 0) o[selNo] = v & 0xffff;
    },
    warn(m) { this.warnings.push(m); },
    currentRoomNumber: () => 0,
    /** Makes a sound object at an address. */
    newObject(addr, props) {
      const o = {};
      for (const [k, v] of Object.entries(props)) o[sel[k]] = v & 0xffff;
      objects.set(addr, o);
      return addr;
    },
    get(obj, name) { return objects.get(obj)[sel[name]] ?? 0; },
    set(obj, name, v) { objects.get(obj)[sel[name]] = v & 0xffff; },
  };
  return s;
}

const cloneObjects = (objects) => new Map([...objects].map(([k, v]) => [k, { ...v }]));

// kDoSound subfunction numbers
const D0 = { Init: 0, Play: 1, Dispose: 3, Mute: 4, Stop: 5, Pause: 6, MasterVolume: 8, Update: 9, Fade: 10, GetPolyphony: 11 };
const D1 = {
  MasterVolume: 0, Mute: 1, GetPolyphony: 3, GetAudioCapability: 4, Init: 6, Dispose: 7, Play: 8, Stop: 9, Pause: 10, Fade: 11,
  SetHold: 12, SetVolume: 14, SetPriority: 15, SetLoop: 16, UpdateCues: 17, SendMidi: 18, GlobalReverb: 19, Update: 20,
};

/** The same calls in the numbering of SCI1 early games. */
const D1E = {
  MasterVolume: 0, Mute: 1, GetPolyphony: 3, Update: 4, Init: 5, Dispose: 6, Play: 7, Stop: 8, Pause: 9, Fade: 10,
  UpdateCues: 11, SendMidi: 12, GlobalReverb: 13, SetHold: 14,
};

const doSound = (s, ...args) => soundKernels.DoSound(s, args.map((a) => a & 0xffff));
const doAudio = (s, ...args) => soundKernels.DoAudio(s, args.map((a) => a & 0xffff));
const doSync = (s, ...args) => soundKernels.DoSync(s, args.map((a) => a & 0xffff));

/** A SCI0 game state on the SCI0 template with a recording null driver (standing in for the AdLib card). */
function sci0State(options = {}) {
  const game = options.game ?? loadTemplateGame('sci0');
  const s = makeState(game, { sciVersion: SciVersion.V0_LATE, soundType: SciVersion.V0_LATE, ...options });
  const driver = options.driver ?? new MidiPlayer_Null(SciVersion.V0_LATE, { record: true });
  s.sound = createSound(s, { driver, output: options.output });
  /** One engine tick, then what kGetEvent does for a SCI0 game. */
  s.tick = (n = 1) => {
    for (let i = 0; i < n; i++) {
      s.sound.onTick();
      s.sound.updateSci0Cues();
    }
  };
  return { s, driver, game };
}

/** A SCI1.1 game state (DoSound type "SCI1 late") on the SCI1.1 template. */
function sci1State(options = {}) {
  const game = options.game ?? loadTemplateGame('sci11');
  const s = makeState(game, { sciVersion: SciVersion.V1_1, soundType: SciVersion.V1_LATE, ...options });
  const driver = options.driver ?? new MidiPlayer_Null(SciVersion.V1_LATE, { record: true });
  s.sound = createSound(s, { driver, output: options.output });
  /** One engine tick, then the cue update the Sound class does every game cycle. */
  s.tick = (n = 1, objs = [...s.objects.keys()]) => {
    for (let i = 0; i < n; i++) {
      s.sound.onTick();
      for (const obj of objs) if (s.sound.music.getSlot(obj)) doSound(s, D1.UpdateCues, obj);
    }
  };
  return { s, driver, game };
}

// ---- made-up sound resources ---------------------------------------------------------------------

/** Encodes [tick, ...bytes] events as a delta-timed stream ending in 0xFC. */
function midiStream(events, endTick) {
  const out = [];
  let last = 0;
  const delta = (tick) => {
    let d = tick - last;
    last = tick;
    while (d >= 240) { out.push(0xf8); d -= 240; }
    out.push(d);
  };
  for (const [tick, ...bytes] of [...events].sort((a, b) => a[0] - b[0])) {
    delta(tick);
    out.push(...bytes);
  }
  delta(endTick ?? last);
  out.push(0xfc);
  return out;
}

/**
 * A SCI0 (late) sound: the 0x21 byte header, then one stream.
 * @param {Array} events [tick, status, op1, op2?]
 * @param {{ voices?: object, endTick?: number }} options voices: { channel: count } for the AdLib card
 */
function sci0Sound(events, { voices = { 0: 2 }, endTick } = {}) {
  const header = new Array(0x21).fill(0);
  for (const [ch, count] of Object.entries(voices)) {
    header[1 + ch * 2] = count;
    header[2 + ch * 2] = 0x04 | 0x10 | 0x20; // AdLib, PCjr, PC speaker
  }
  return Uint8Array.from([...header, ...midiStream(events, endTick)]);
}

/**
 * A SCI1 sound with one track per given device type.
 * @param {Array<{ number: number, flags?: number, poly?: number, prio?: number, events: Array, endTick?: number }>} channels
 * @param {number[]} [types] track types (0 = AdLib, 0x13 = PCjr, 0x12 = PC speaker)
 */
function sci1Sound(channels, types = [0, 0x13, 0x12]) {
  const datas = channels.map((c) => [(c.number & 0x0f) | ((c.flags ?? 0) << 4), (c.poly ?? 1) | ((c.prio ?? 0) << 4), ...midiStream(c.events, c.endTick)]);
  const headerSize = types.length * (1 + channels.length * 6 + 1) + 1;
  const header = [];
  for (const type of types) {
    header.push(type);
    let offset = headerSize;
    for (const d of datas) {
      header.push(0, 0, offset & 0xff, offset >> 8, d.length & 0xff, d.length >> 8);
      offset += d.length;
    }
    header.push(0xff);
  }
  header.push(0xff);
  return Uint8Array.from([...header, ...datas.flat()]);
}

const soundKey = (n) => `${ResourceType.Sound}:${n}`;

/** Counts the note-ons of a SCI0 sound on the channels of a mask, reading the resource's stream directly. */
function countSci0Notes(data, mask) {
  const params = [2, 2, 2, 2, 1, 1, 2, 0];
  let pos = 0x21;
  let status = 0;
  let count = 0;
  while (pos < data.length) {
    const delta = data[pos++];
    if (delta === 0xfc) break;
    if (delta === 0xf8) continue;
    if (data[pos] === 0xfc) break;
    if (data[pos] & 0x80) status = data[pos++];
    const op1 = data[pos++];
    const op2 = params[(status >> 4) - 8] === 2 ? data[pos++] : 0;
    void op1;
    if ((status & 0xf0) === 0x90 && op2 > 0 && (mask & (1 << (status & 0x0f)))) count++;
  }
  return count;
}
const notes = (driver) => driver.midiEvents().filter(([, status, , op2]) => (status & 0xf0) === 0x90 && op2 > 0);

// ---- sound resources ---------------------------------------------------------------------------

describe('SoundResource', () => {
  test('parses every sound of the SCI0 template', () => {
    const game = loadTemplateGame('sci0');
    const resMan = { find: (t, n) => game.get(t, n)?.data ?? null };
    const numbers = game.list(ResourceType.Sound).map((b) => b.number);
    assert.ok(numbers.length >= 3);
    for (const number of numbers) {
      const res = new SoundResource(number, resMan, SciVersion.V0_LATE);
      assert.ok(res.exists(), `sound ${number}`);
      const track = res.getTrackByType(0x04);
      assert.equal(track, res.getTrackByType(0x10), 'SCI0 has one track for all devices');
      assert.equal(track.header.length, 0x21);
      assert.equal(track.channelCount, track.channels.length);
      assert.ok(track.channels[0].data.length > 0);
      assert.equal(track.channels[0].flags & 2, 2, 'SCI0 channels are never remapped');
      assert.equal(res.getSoundPriority(), 0xff);
      // The control channel is always played; the masks differ per device
      const adlib = res.getChannelFilterMask(0x04, false);
      assert.equal(adlib & 0x8000, 0x8000);
      const raw = game.get(ResourceType.Sound, number).data;
      for (let ch = 0; ch < 15; ch++) {
        if (ch === 9) continue;
        assert.equal(!!(adlib & (1 << ch)), !!(raw[2 + ch * 2] & 0x04), `sound ${number} channel ${ch}`);
      }
      assert.equal(res.getChannelFilterMask(0x04, true) & (1 << 9), 1 << 9, 'the rhythm channel on request');
    }
    assert.equal(new SoundResource(4711, resMan, SciVersion.V0_LATE).exists(), false);
  });

  test('parses every sound of the SCI1.1 template', () => {
    const game = loadTemplateGame('sci11');
    const resMan = { find: (t, n) => game.get(t, n)?.data ?? null };
    const numbers = game.list(ResourceType.Sound).map((b) => b.number);
    assert.ok(numbers.length >= 1);
    for (const number of numbers) {
      for (const version of [SciVersion.V1_EARLY, SciVersion.V1_LATE]) {
        const res = new SoundResource(number, resMan, version);
        assert.ok(res.exists(), `sound ${number}`);
        assert.ok(res.trackCount > 0);
        for (const track of res.tracks) {
          assert.equal(track.channelCount, track.channels.length);
          for (const channel of track.channels) {
            assert.ok(channel.number <= 15 || channel.number === 0xfe);
            assert.ok(channel.data.length > 0);
          }
        }
        assert.equal(res.getChannelFilterMask(0, false), 0, 'no filter mask for SCI1 sounds');
      }
    }
    const res = new SoundResource(1000, resMan, SciVersion.V1_LATE);
    assert.deepEqual(res.tracks.map((t) => t.type), [0, 7, 12, 9, 18, 19]);
    const adlib = res.getTrackByType(0);
    assert.equal(adlib.channels[0].number, 1);
    assert.equal(adlib.channels[0].poly, 1);
    assert.equal(adlib.digitalChannelNr, -1);
    assert.equal(res.getTrackByType(0x55), null);
    assert.equal(res.getDigitalTrack(), null);
  });

  test('SCI0 early header, digital sample channel, corrupt data', () => {
    // SCI0 early: 0x11 byte header, one byte per channel (voices << 4 | device bits)
    const early = Uint8Array.from([0, 0x21, 0x12, ...new Array(13).fill(0), 0x08, 0x00, 0x90, 60, 100, 10, 60, 0, 0, 0xfc]);
    let res = new SoundResource(1, { find: () => early }, SciVersion.V0_EARLY);
    const track = res.getTrackByType(0);
    assert.equal(track.header.length, 0x11);
    assert.equal(track.channels[0].data.length, early.length - 0x11);
    assert.equal(res.getChannelFilterMask(0x01, false), 0x8001); // AdLib: channel 0 and the control channel
    assert.equal(res.getChannelFilterMask(0x02, false), 0x8002); // PCjr: channel 1
    assert.equal(res.getInitialVoiceCount(0), 2);

    // SCI0 late with a sample behind the stream: 44 byte sample header (rate at 14, size at 32)
    const sampleHeader = new Array(44).fill(0);
    sampleHeader[14] = 0x11; sampleHeader[15] = 0x2b; // 11025
    sampleHeader[32] = 4;
    const withSample = Uint8Array.from([2, ...new Array(0x20).fill(0), 0, 0xfc, ...sampleHeader, 128, 255, 0, 128]);
    res = new SoundResource(1, { find: () => withSample }, SciVersion.V0_LATE);
    const t = res.getTrackByType(0);
    assert.equal(t.channelCount, 2);
    assert.equal(t.digitalChannelNr, 1);
    assert.equal(t.digitalSampleRate, 11025);
    assert.equal(t.digitalSampleSize, 4);
    assert.deepEqual([...t.channels[1].data], [128, 255, 0, 128]);
    assert.deepEqual([...t.channels[0].data], [0, 0xfc]);
    assert.equal(res.getDigitalTrack(), t);

    // The sample flag without a sample (early SQ3, sound 35)
    const warnings = [];
    const noSample = Uint8Array.from([2, ...new Array(0x20).fill(0), 0, 0xfc]);
    res = new SoundResource(35, { find: () => noSample }, SciVersion.V0_LATE, (m) => warnings.push(m));
    assert.equal(res.getTrackByType(0).channelCount, 1);
    assert.equal(warnings.length, 1);

    // A SCI0 sound in a SCI1 game has no SCI1 header: it does not exist for the SCI1 code
    res = new SoundResource(1, { find: () => Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7]) }, SciVersion.V1_LATE, (m) => warnings.push(m));
    assert.equal(res.exists(), false);
    // Channel offsets beyond the resource are left out
    res = new SoundResource(1, { find: () => Uint8Array.from([0, 0, 0, 0xff, 0x7f, 4, 0, 0xff, 0xff]) }, SciVersion.V1_LATE, (m) => warnings.push(m));
    assert.equal(res.exists(), true);
    assert.equal(res.getTrackByType(0).channelCount, 0);

    assert.throws(() => new SoundResource(1, { find: () => early }, SciVersion.V01), /unsupported/);
  });

  test('a SCI1 sound with a digital channel and a priority', () => {
    const data = sci1Sound([{ number: 0, poly: 2, prio: 1, events: [[0, 0x90, 60, 100], [10, 0x80, 60, 0]] }], [0]);
    // append an 0xF0 "priority" track and a track with a sample channel by hand
    const sample = [0xfe, 0, 0x11, 0x2b, 6, 0, 1, 0, 5, 0, 1, 2, 3, 4, 5, 6];
    const body = [...data.subarray(9)]; // channel data of the first track
    const header = [0, 0, 0, 25, 0, body.length, 0, 0xff, 0xf0, 7, 0, 0, 0, 0, 0, 0xff, 4, 0, 0, 25 + body.length, 0, sample.length, 0, 0xff, 0xff];
    const bytes = Uint8Array.from([...header, ...body, ...sample]);
    const res = new SoundResource(9, { find: () => bytes }, SciVersion.V1_LATE);
    assert.equal(res.trackCount, 3);
    assert.equal(res.getSoundPriority(), 7);
    const digital = res.getDigitalTrack();
    assert.equal(digital.type, 4);
    assert.equal(digital.digitalSampleRate, 11025);
    assert.equal(digital.digitalSampleSize, 6);
    assert.equal(digital.digitalSampleStart, 1);
    assert.equal(digital.digitalSampleEnd, 5);
    assert.deepEqual([...digital.channels[0].data], [1, 2, 3, 4, 5, 6]);
    const midi = res.getTrackByType(0);
    assert.equal(midi.channels[0].poly, 2);
    assert.equal(midi.channels[0].prio, 1);
  });
});

// ---- SCI0: playing, signals, cues, loops ---------------------------------------------------------

describe('SCI0 sounds', () => {
  test('a sound plays to its end: state, signal and handle', () => {
    const { s, driver } = sci0State();
    const obj = s.newObject(0x1000, { number: 1, loop: 1, priority: 0 });
    assert.equal(doSound(s, D0.Init, obj), undefined);
    assert.equal(s.get(obj, 'state'), kSoundInitialized);
    assert.equal(s.get(obj, 'handle'), 0);
    doSound(s, D0.Play, obj);
    assert.equal(s.get(obj, 'state'), kSoundPlaying);
    assert.equal(s.get(obj, 'handle'), obj, 'the handle of a live sound is not 0');
    assert.equal(s.get(obj, 'signal'), 0);
    assert.equal(driver.midiEvents().length, 0, 'no MIDI reaches the driver before the next tick');

    // Sound 1 of the template ends at tick 177; its loop marker at tick 16 is no signal for the scripts.
    const entry = s.sound.music.getSlot(obj);
    for (let t = 1; t < 177; t++) {
      s.tick();
      assert.equal(entry.ticker, t);
      assert.equal(s.get(obj, 'state'), kSoundPlaying, `tick ${t}`);
      assert.equal(s.get(obj, 'signal'), 0, `tick ${t}`);
    }
    s.tick();
    assert.equal(s.get(obj, 'signal'), SIGNAL_OFFSET);
    assert.equal(s.get(obj, 'state'), kSoundStopped);
    assert.equal(s.get(obj, 'loop'), 0, 'the loop count is written back');
    assert.equal(entry.status, kSoundStopped);
    assert.equal(s.get(obj, 'handle'), obj, 'SCI0 keeps the handle until the sound is disposed');

    // The first tick: the SCI0 header goes to the driver, then the events of ticks 0 and 1
    assert.equal(driver.events[0].type, 'volume');
    assert.equal(driver.events.find((e) => e.type === 'initTrack').tick, 0);
    // only channels the AdLib card plays (and nothing for the control channel)
    const mask = new SoundResource(1, s.resMan, SciVersion.V0_LATE).getChannelFilterMask(0x04, false);
    const expectedNotes = countSci0Notes(s.resMan.find(ResourceType.Sound, 1), mask & 0x7fff);
    assert.ok(expectedNotes > 40);
    assert.equal(notes(driver).length, expectedNotes);
    for (const [, status] of notes(driver)) assert.ok(mask & (1 << (status & 0x0f)) && (status & 0x0f) !== 15);

    doSound(s, D0.Dispose, obj);
    assert.equal(s.get(obj, 'handle'), 0);
    assert.equal(s.sound.music.getSlot(obj), null);
    assert.deepEqual(s.warnings, []);
  });

  test('signals and cues fire at their ticks', () => {
    const resources = new Map();
    resources.set(soundKey(50), sci0Sound([
      [0, 0xc0, 3],
      [0, 0x90, 60, 100],
      [5, 0xcf, 10], // signal 10
      [8, 0xbf, 0x60, 3], // cumulative cue + 3
      [8, 0x80, 60, 0],
      [12, 0xcf, 20],
      [12, 0xcf, 21], // two signals on one tick: the second waits its turn
      [20, 0xbf, 0x60, 1],
      [30, 0x90, 62, 90],
      [35, 0x80, 62, 0],
    ], { endTick: 40 }));
    const { s, driver } = sci0State({ resources });
    const obj = s.newObject(0x2000, { number: 50, loop: 1 });
    doSound(s, D0.Init, obj);
    doSound(s, D0.Play, obj);
    const seen = [];
    let last = 0;
    let lastInc = 0;
    for (let t = 1; t <= 45; t++) {
      s.tick();
      const signal = s.get(obj, 'signal');
      const dataInc = s.get(obj, 'dataInc');
      if (signal !== last || dataInc !== lastInc) seen.push([t, signal, dataInc]);
      last = signal;
      lastInc = dataInc;
    }
    assert.deepEqual(seen, [
      [5, 10, 0],
      [8, 127 + 3, 3],
      [12, 20, 3],
      [13, 21, 3],
      [20, 127 + 4, 4],
      [40, SIGNAL_OFFSET, 4],
    ]);
    assert.equal(s.get(obj, 'state'), kSoundStopped);
    // The notes arrive on their ticks (ticks 0 and 1 both play on the first engine tick)
    assert.deepEqual(notes(driver), [[0, 0x90, 60, 100], [29, 0x90, 62, 90]]);
    assert.deepEqual(driver.midiEvents().filter(([, st]) => st === 0xc0), [[0, 0xc0, 3, 0]]);
  });

  test('a game without dataInc and vol selectors: a cue is told once, update leaves the volume alone', () => {
    // The Sound class of SCI0 has neither property, and passes its handle to stop, dispose and fade.
    const resources = new Map();
    resources.set(soundKey(51), sci0Sound([
      [0, 0x90, 60, 100], [5, 0xcf, 10], [8, 0xbf, 0x60, 1], [20, 0xbf, 0x60, 2], [30, 0x80, 60, 0],
    ], { endTick: 40 }));
    const { s, driver } = sci0State({ resources });
    s.sel.dataInc = -1;
    s.sel.vol = -1;
    const obj = s.newObject(0x2000, { number: 51, loop: 1 });
    doSound(s, D0.Init, obj);
    doSound(s, D0.Play, obj);
    const handle = s.get(obj, 'handle');
    const cued = [];
    for (let t = 1; t <= 25; t++) {
      s.tick();
      // Sound:check
      const signal = s.get(obj, 'signal');
      if (signal) {
        cued.push([t, signal]);
        s.set(obj, 'signal', 0);
      }
      if (t === 10) {
        driver.clear();
        doSound(s, D0.Update, obj); // Sound:changeState
        assert.deepEqual(driver.events.filter((e) => e.type === 'volume'), []);
      }
    }
    assert.deepEqual(cued, [[5, 10], [8, 128], [20, 130]]);
    doSound(s, D0.Fade, handle);
    assert.equal(s.sound.music.getSlot(obj).fadeStep, -5);
    doSound(s, D0.Stop, handle);
    assert.equal(s.get(obj, 'state'), kSoundStopped);
    doSound(s, D0.Dispose, handle);
    assert.equal(s.get(obj, 'handle'), 0);
  });

  test('SCI0 early passes the loop marker on as signal 127', () => {
    const game = loadTemplateGame('sci0');
    const early = Uint8Array.from([0, 0x21, ...new Array(14).fill(0), 0x08,
      0, 0x90, 60, 100, 4, 0xcf, 0x7f, 6, 0x80, 60, 0, 2, 0xfc]);
    const resources = new Map([[soundKey(60), early]]);
    const s = makeState(game, { sciVersion: SciVersion.V0_EARLY, soundType: SciVersion.V0_EARLY, resources });
    const driver = new MidiPlayer_Null(SciVersion.V0_EARLY, { record: true });
    s.sound = createSound(s, { driver });
    assert.equal(driver.getPlayId(), 0x09);
    const obj = s.newObject(0x2100, { number: 60, loop: 1 });
    doSound(s, D0.Init, obj);
    doSound(s, D0.Play, obj);
    const seen = [];
    for (let t = 1; t <= 13; t++) {
      s.sound.onTick();
      s.sound.updateSci0Cues();
      seen.push(s.get(obj, 'signal'));
    }
    assert.equal(seen[2], 0);
    assert.equal(seen[3], 127, 'at tick 4');
    assert.equal(seen[11], SIGNAL_OFFSET, 'at tick 12');
    assert.deepEqual(notes(driver), [[0, 0x90, 60, 100]]);
  });

  test('a looping sound loops at its loop point', () => {
    // Template sound 1: loop marker at tick 16, end at tick 177. Played twice: 177 + (177 - 16) ticks.
    const { s, driver } = sci0State();
    const obj = s.newObject(0x1000, { number: 1, loop: 2 });
    doSound(s, D0.Init, obj);
    doSound(s, D0.Play, obj);
    const entry = s.sound.music.getSlot(obj);
    s.tick(176);
    assert.equal(entry.ticker, 176);
    assert.equal(s.get(obj, 'loop'), 2);
    s.tick();
    assert.equal(entry.ticker, 16, 'back at the loop point, on the same tick');
    assert.equal(s.get(obj, 'loop'), 1);
    assert.equal(s.get(obj, 'state'), kSoundPlaying);
    assert.equal(s.get(obj, 'signal'), 0);
    s.tick(160);
    assert.equal(entry.ticker, 176);
    assert.equal(s.get(obj, 'state'), kSoundPlaying);
    s.tick();
    assert.equal(s.get(obj, 'state'), kSoundStopped);
    assert.equal(s.get(obj, 'signal'), SIGNAL_OFFSET);

    // The second round repeats the notes from the loop point on, 161 ticks later. (The driver's tick count
    // is one behind the song's: the events of song tick 177, the jump and the notes at the loop point all
    // arrive during engine tick 177, the driver's 176.)
    const all = notes(driver);
    const first = all.filter(([t]) => t < 176);
    const second = all.filter(([t]) => t >= 176);
    const fromLoop = first.filter(([t]) => t >= 15).map(([t, ...rest]) => [t + 161, ...rest]);
    assert.ok(fromLoop.length > 50);
    assert.deepEqual(second, fromLoop);

    // loop -1: forever
    const { s: s2 } = sci0State();
    const obj2 = s2.newObject(0x1000, { number: 1, loop: -1 });
    doSound(s2, D0.Init, obj2);
    doSound(s2, D0.Play, obj2);
    s2.tick(177 + 161 * 5 + 10);
    assert.equal(s2.get(obj2, 'state'), kSoundPlaying);
    assert.equal(s2.sound.music.getSlot(obj2).ticker, 26);
    assert.equal(s2.get(obj2, 'loop'), 0xffff - 6);
  });

  test('a sound with loop 0 never starts; stop ends a sound at once', () => {
    const { s, driver } = sci0State();
    const obj = s.newObject(0x1000, { number: 1, loop: 0 });
    doSound(s, D0.Init, obj);
    doSound(s, D0.Play, obj);
    s.tick(20);
    assert.equal(notes(driver).length, 0);
    assert.equal(s.get(obj, 'state'), kSoundPlaying);

    const other = s.newObject(0x1100, { number: 2, loop: 1, priority: 5 });
    doSound(s, D0.Init, other);
    doSound(s, D0.Play, other);
    s.tick(30);
    assert.ok(notes(driver).length > 0);
    doSound(s, D0.Stop, other);
    assert.equal(s.get(other, 'state'), kSoundStopped);
    assert.equal(s.get(other, 'signal'), 0, 'SCI0 sets no signal on a stop');
    driver.clear();
    s.tick(10);
    // the stop sends the notes off, nothing follows
    assert.equal(notes(driver).length, 0);
    assert.ok(driver.midiEvents().some(([, st, op1]) => (st & 0xf0) === 0xb0 && op1 === 0x7b));
  });

  test('fade', () => {
    const { s, driver } = sci0State();
    const obj = s.newObject(0x1000, { number: 2, loop: -1 });
    doSound(s, D0.Init, obj);
    doSound(s, D0.Play, obj);
    s.tick(30);
    assert.equal(doSound(s, D0.Fade, 0), undefined, 'a fade of no object is ignored');
    driver.clear();
    doSound(s, D0.Fade, obj);
    const entry = s.sound.music.getSlot(obj);
    // 5 units down every 11 ticks: 127 -> 0 takes 26 steps
    let ticks = 0;
    while (s.get(obj, 'state') === kSoundPlaying && ticks < 1000) {
      s.tick();
      ticks++;
    }
    assert.equal(ticks, 25 * 11 + 1);
    assert.equal(s.get(obj, 'signal'), SIGNAL_OFFSET);
    assert.equal(s.get(obj, 'state'), kSoundStopped);
    assert.equal(entry.volume, 0);
    const volumes = driver.events.filter((e) => e.type === 'volume').map((e) => e.value);
    assert.equal(volumes.length, 26);
    assert.equal(volumes[0], Math.trunc(122 * 15 / 127));
    assert.equal(volumes.at(-1), 0);
    for (let i = 1; i < volumes.length; i++) assert.ok(volumes[i] <= volumes[i - 1]);

    // A fade of a sound that is not playing sets the signal right away
    const idle = s.newObject(0x1200, { number: 1, loop: 1 });
    doSound(s, D0.Init, idle);
    doSound(s, D0.Fade, idle);
    assert.equal(s.get(idle, 'signal'), SIGNAL_OFFSET);
  });

  test('pause and resume', () => {
    const straight = sci0State();
    const a = straight.s.newObject(0x1000, { number: 1, loop: 1 });
    doSound(straight.s, D0.Init, a);
    doSound(straight.s, D0.Play, a);
    straight.s.tick(177);

    const { s, driver } = sci0State();
    const obj = s.newObject(0x1000, { number: 1, loop: 1 });
    doSound(s, D0.Init, obj);
    doSound(s, D0.Play, obj);
    s.tick(60);
    assert.equal(doSound(s, D0.Pause, 1), 0);
    assert.equal(s.get(obj, 'state'), kSoundPaused);
    const entry = s.sound.music.getSlot(obj);
    assert.equal(entry.status, kSoundPaused);
    const before = driver.events.length;
    s.tick(100);
    assert.equal(entry.ticker, 60, 'the position stands still');
    // the pause turned the notes off; nothing plays while paused
    assert.equal(notes(driver).filter(([t]) => t >= 60).length, 0);
    assert.ok(driver.events.length > before);
    assert.equal(doSound(s, D0.Pause, 0), 1);
    assert.equal(s.get(obj, 'state'), kSoundPlaying);
    assert.equal(doSound(s, D0.Pause, 0), 0, 'nothing left to resume');
    s.tick(116);
    assert.equal(s.get(obj, 'state'), kSoundPlaying);
    s.tick();
    assert.equal(s.get(obj, 'state'), kSoundStopped);
    assert.equal(s.get(obj, 'signal'), SIGNAL_OFFSET);

    // After the pause the same notes follow, 100 ticks later
    const expected = notes(straight.driver).map(([t, ...rest]) => (t >= 60 ? [t + 100, ...rest] : [t, ...rest]));
    assert.deepEqual(notes(driver), expected);
  });

  test('priorities: a higher priority sound interrupts, a lower one waits', () => {
    const { s, driver } = sci0State();
    const music = s.newObject(0x1000, { number: 2, loop: 1, priority: 0 });
    const jingle = s.newObject(0x1100, { number: 1, loop: 1, priority: 10 });
    const low = s.newObject(0x1200, { number: 1, loop: 1, priority: -1 });
    doSound(s, D0.Init, music);
    doSound(s, D0.Play, music);
    s.tick(50);
    const m = s.sound.music;

    // lower priority: queued (paused) until the music is over
    doSound(s, D0.Init, low);
    doSound(s, D0.Play, low);
    assert.equal(m.getSlot(low).status, kSoundPaused);
    assert.equal(m.getSlot(music).status, kSoundPlaying);

    // higher priority: plays at once, the music is paused
    doSound(s, D0.Init, jingle);
    doSound(s, D0.Play, jingle);
    assert.equal(m.getSlot(jingle).status, kSoundPlaying);
    assert.equal(m.getSlot(music).status, kSoundPaused);
    assert.deepEqual(m.getPlayList().map((e) => e.soundObj), [jingle, music, low], 'ordered by priority');
    s.tick(100);
    assert.equal(m.getSlot(music).ticker, 50);
    assert.equal(m.getSlot(jingle).ticker, 100);
    s.tick(77);
    // the jingle is over: the music carries on where it was
    assert.equal(s.get(jingle, 'state'), kSoundStopped);
    assert.equal(s.get(jingle, 'signal'), SIGNAL_OFFSET);
    assert.equal(m.getSlot(music).status, kSoundPlaying);
    assert.equal(s.get(music, 'state'), kSoundPlaying);
    assert.equal(m.getSlot(low).status, kSoundPaused);
    s.tick(452 - 50 - 1);
    assert.equal(m.getSlot(music).ticker, 451);
    s.tick();
    assert.equal(s.get(music, 'state'), kSoundStopped);
    // now the waiting sound gets its turn, from its start
    assert.equal(m.getSlot(low).status, kSoundPlaying);
    assert.equal(s.get(low, 'state'), kSoundPlaying);
    const before = notes(driver).length;
    s.tick(177);
    assert.equal(s.get(low, 'state'), kSoundStopped);
    const mask = new SoundResource(1, s.resMan, SciVersion.V0_LATE).getChannelFilterMask(0x04, false);
    assert.equal(notes(driver).length - before, countSci0Notes(s.resMan.find(ResourceType.Sound, 1), mask & 0x7fff));
    assert.equal(m.getFirstSlotWithStatus(kSoundPlaying), null);
  });

  test('master volume, mute, polyphony', () => {
    const { s, driver } = sci0State();
    assert.equal(doSound(s, D0.GetPolyphony), 9);
    assert.equal(doSound(s, D0.MasterVolume), 15);
    assert.equal(doSound(s, D0.MasterVolume, 8), 15);
    assert.equal(doSound(s, D0.MasterVolume, 99), 8);
    assert.equal(doSound(s, D0.MasterVolume), 15);
    const obj = s.newObject(0x1000, { number: 1, loop: 1 });
    doSound(s, D0.Init, obj);
    doSound(s, D0.Play, obj);
    s.tick(2);
    driver.clear();
    s.sound.setMasterVolume(7);
    assert.deepEqual(driver.events, [{ tick: 2, type: 'volume', value: 7 }]);
    assert.equal(doSound(s, D0.Mute), 1);
    assert.equal(doSound(s, D0.Mute, 0), 1);
    assert.equal(doSound(s, D0.Mute), 0);
    assert.deepEqual(driver.events.at(-1), { tick: 2, type: 'playSwitch', value: false });
    assert.equal(doSound(s, 99), undefined, 'an unknown subfunction is reported, not fatal');
    assert.equal(s.warnings.length, 1);
  });

  test('a sound with a digital sample plays the sample when its MIDI part is empty', () => {
    const sampleHeader = new Array(44).fill(0);
    sampleHeader[14] = 0x11; sampleHeader[15] = 0x2b; // 11025 Hz
    const samples = new Array(2000).fill(0).map((_, i) => 128 + Math.round(100 * Math.sin(i / 5)));
    sampleHeader[32] = samples.length & 0xff; sampleHeader[33] = samples.length >> 8;
    const resources = new Map([[soundKey(70), Uint8Array.from([2, ...new Array(0x20).fill(0), 0, 0xfc, ...sampleHeader, ...samples])]]);
    const chunks = [];
    const output = new BufferOutput({ sampleRate: 22050, onChunk: (c) => chunks.push(c) });
    const { s } = sci0State({ resources, output });
    s.sound.useDigitalSFX = false;
    const obj = s.newObject(0x1000, { number: 70, loop: 1 });
    doSound(s, D0.Init, obj);
    const entry = s.sound.music.getSlot(obj);
    assert.equal(entry.isSample, true);
    assert.equal(entry.pMidiParser, null);
    doSound(s, D0.Play, obj);
    assert.equal(s.sound.isDigitalSamplePlaying(), true);
    // 2000 samples at 11025 Hz last 10.9 ticks
    s.tick(10);
    assert.equal(s.get(obj, 'state'), kSoundPlaying);
    assert.equal(entry.ticker, 10);
    s.tick();
    assert.equal(s.sound.isDigitalSamplePlaying(), false);
    assert.equal(s.get(obj, 'state'), kSoundStopped);
    assert.equal(s.get(obj, 'signal'), SIGNAL_OFFSET, 'a finished sample signals also in SCI0');
    const peak = Math.max(...chunks.slice(0, 10).map((c) => Math.max(...c)));
    assert.ok(peak > 0.5 && peak <= 1, `the sample is in the output (peak ${peak})`);
  });
});

// ---- SCI1 ----------------------------------------------------------------------------------------

/**
 * A melody channel: a program change, then a note every `step` ticks (on at 1, 11, 21..., off at 10, 20...).
 * A song ends with its last event (the time before a channel's end marker is not kept): at count * step.
 */
function melody(number, { poly = 1, prio = 0, flags = 0, count = 10, step = 10, base = 60 } = {}) {
  const events = [[0, 0xc0 | number, 5 + number], [0, 0xb0 | number, 7, 100]];
  for (let i = 0; i < count; i++) {
    events.push([i * step + 1, 0x90 | number, base + i, 100]);
    events.push([(i + 1) * step, 0x80 | number, base + i, 0]);
  }
  return { number, poly, prio, flags, events };
}

describe('SCI1 sounds', () => {
  test('a sound plays to its end: handle, signal, min/sec/frame, cues', () => {
    const resources = new Map();
    resources.set(soundKey(200), sci1Sound([
      melody(0, { count: 12, step: 10 }),
      { number: 15, events: [[0, 0xcf, 4], [30, 0xcf, 9], [50, 0xbf, 0x60, 0], [70, 0xbf, 0x60, 0]], endTick: 120 },
    ]));
    const { s, driver } = sci1State({ resources });
    const obj = s.newObject(0x3000, { number: 200, loop: 1, priority: 3, vol: 127 });
    doSound(s, D1.Init, obj);
    assert.equal(s.get(obj, 'nodePtr'), obj);
    assert.equal(s.get(obj, 'handle'), 0);
    doSound(s, D1.Play, obj, 0);
    assert.equal(s.get(obj, 'handle'), obj);
    assert.equal(s.get(obj, 'signal'), 0);

    const seen = [];
    let last = 0;
    for (let t = 1; t <= 125 && s.get(obj, 'handle'); t++) {
      s.tick();
      const signal = s.get(obj, 'signal');
      if (signal !== last) seen.push([t, signal, s.get(obj, 'dataInc')]);
      last = signal;
      if (t === 100) {
        assert.equal(s.get(obj, 'min'), 0);
        assert.equal(s.get(obj, 'sec'), 1);
        assert.equal(s.get(obj, 'frame'), 20);
      }
    }
    // The signal on tick 0 is not passed on (as in SSCI); cues count up from 127
    assert.deepEqual(seen, [[30, 9, 0], [50, 128, 1], [70, 129, 2], [120, SIGNAL_OFFSET, 2]]);
    assert.equal(s.get(obj, 'handle'), 0, 'the handle goes to 0 when the sound ends');
    assert.equal(s.sound.music.getSlot(obj).status, kSoundStopped);
    assert.equal(notes(driver).length, 12);
    // one channel: mapped to the highest free device channel (8: the SCI1.1 AdLib patch has a rhythm key map)
    assert.ok(notes(driver).every(([, status]) => status === 0x98));
    assert.equal(s.get(obj, 'vol'), 127);
  });

  test('channel remapping with two sounds', () => {
    const resources = new Map();
    resources.set(soundKey(201), sci1Sound([melody(0, { poly: 2 }), melody(1, { poly: 2, base: 40 })]));
    resources.set(soundKey(202), sci1Sound([melody(0, { poly: 1, base: 70 }), melody(1, { poly: 1, base: 80 })]));
    const { s, driver } = sci1State({ resources });
    const x = s.newObject(0x3000, { number: 201, loop: 1, priority: 1, vol: 127 });
    const y = s.newObject(0x3100, { number: 202, loop: 1, priority: 9, vol: 127 });
    const m = s.sound.music;
    doSound(s, D1.Init, x);
    doSound(s, D1.Play, x, 0);
    const mapOf = () => m.getChannelMap().map((u, dev) => (u.song ? `${dev}:${u.song.soundObj === x ? 'x' : 'y'}${u.channel}` : null)).filter(Boolean);
    // the song's channels go to the highest free device channels (8 is the last one: the SCI1.1 AdLib
    // patch has a rhythm key map, which keeps 9 and up out of the remapping)
    assert.deepEqual(mapOf(), ['7:x0', '8:x1']);
    s.tick(15);
    doSound(s, D1.Init, y);
    doSound(s, D1.Play, y, 0);
    // The playing channels stay where they are; the new song gets the next free device channels
    assert.deepEqual(mapOf(), ['5:y0', '6:y1', '7:x0', '8:x1']);
    assert.deepEqual(m.getPlayList().map((e) => e.soundObj), [y, x], 'higher priority first');
    driver.clear();
    s.tick(20);
    const played = notes(driver);
    const byChannel = (status) => played.filter(([, st]) => st === status).map(([, , note]) => note);
    assert.deepEqual(byChannel(0x97), [62, 63]); // x channel 0
    assert.deepEqual(byChannel(0x98), [42, 43]); // x channel 1
    assert.deepEqual(byChannel(0x95), [70, 71]); // y channel 0
    assert.deepEqual(byChannel(0x96), [80, 81]); // y channel 1
    // the new device channels got the song's state: voices, patch, volume
    const setup = driver.midiEvents().filter(([t, st]) => t === 15 && (st & 0x0f) === 5);
    assert.ok(setup.some(([, st, op1, op2]) => st === 0xb5 && op1 === 0x4b && op2 === 1));
    assert.ok(setup.some(([, st, op1]) => st === 0xc5 && op1 === 5));
    assert.ok(setup.some(([, st, op1, op2]) => st === 0xb5 && op1 === 7 && op2 === 100));

    // When x ends its device channels are released
    s.tick(100, [x, y]);
    assert.equal(s.get(x, 'handle'), 0);
    assert.equal(s.get(y, 'handle'), 0);
    assert.deepEqual(mapOf(), []);
  });

  test('voices run out: essential channels win, non-essential ones are dropped', () => {
    const resources = new Map();
    // x: an essential channel of 2 voices and a non-essential one of 4. y (higher priority) needs 5 of the 9.
    resources.set(soundKey(203), sci1Sound([melody(0, { poly: 2, prio: 0 }), melody(1, { poly: 4, prio: 3, base: 40 })]));
    resources.set(soundKey(204), sci1Sound([melody(0, { poly: 5, prio: 0, base: 70, count: 3 })]));
    // z: one essential channel of 6 voices
    resources.set(soundKey(205), sci1Sound([melody(0, { poly: 6, prio: 0, base: 90, count: 20 })]));
    const { s, driver } = sci1State({ resources });
    const m = s.sound.music;
    const name = new Map();
    const mapOf = () => m.getChannelMap().map((u) => (u.song ? `${name.get(u.song.soundObj)}${u.channel}` : null)).filter(Boolean).sort();
    const x = s.newObject(0x3000, { number: 203, loop: 1, priority: 1, vol: 127 });
    const y = s.newObject(0x3100, { number: 204, loop: 1, priority: 9, vol: 127 });
    const z = s.newObject(0x3200, { number: 205, loop: 1, priority: 20, vol: 127 });
    name.set(x, 'x').set(y, 'y').set(z, 'z');
    doSound(s, D1.Init, x);
    doSound(s, D1.Play, x, 0);
    assert.deepEqual(mapOf(), ['x0', 'x1']);
    doSound(s, D1.Init, y);
    doSound(s, D1.Play, y, 0);
    assert.deepEqual(mapOf(), ['x0', 'y0'], 'the non-essential channel of the lower priority song is dropped');
    s.tick(5);
    driver.clear();
    s.tick(20);
    assert.ok(notes(driver).every(([, , note]) => note >= 60), 'nothing of the dropped channel is heard');
    // y ends after 30 ticks: x gets its second channel back
    s.tick(10, [x, y]);
    assert.equal(s.get(y, 'handle'), 0);
    assert.deepEqual(mapOf(), ['x0', 'x1']);

    // z needs 6 voices: with x's essential 2 that fits, x's other channel goes again
    doSound(s, D1.Init, z);
    doSound(s, D1.Play, z, 0);
    assert.deepEqual(mapOf(), ['x0', 'z0']);
    doSound(s, D1.Stop, z);
    assert.equal(s.get(z, 'handle'), 0);
    assert.equal(s.get(z, 'signal'), SIGNAL_OFFSET);
    assert.deepEqual(mapOf(), ['x0', 'x1']);

    // Two songs whose essential channels do not fit together: the lower priority song is left out
    resources.set(soundKey(206), sci1Sound([melody(0, { poly: 6, prio: 0, base: 30, count: 30 })]));
    const w = s.newObject(0x3300, { number: 206, loop: 1, priority: 0, vol: 127 });
    name.set(w, 'w');
    doSound(s, D1.Stop, x);
    doSound(s, D1.Init, w);
    doSound(s, D1.Play, w, 0);
    assert.deepEqual(mapOf(), ['w0']);
    doSound(s, D1.Play, z, 0);
    assert.deepEqual(mapOf(), ['z0']);
    assert.equal(m.getSlot(w).status, kSoundPlaying, 'it keeps playing, unheard');
    s.tick(12, [w, z]);
    assert.equal(m.getSlot(w).ticker, 12);
    doSound(s, D1.Stop, z);
    assert.deepEqual(mapOf(), ['w0']);
  });

  test('channel flags: fixed channels, muted channels, playBed', () => {
    const resources = new Map();
    // channel 9 flagged "don't remap" (2), channel 2 flagged "muted" (4)
    resources.set(soundKey(207), sci1Sound([melody(9, { flags: 2, base: 36 }), melody(2, { flags: 4, base: 50 }), melody(3, { base: 70 })]));
    resources.set(soundKey(208), sci1Sound([melody(4, { base: 80 })]));
    // on a device without a rhythm key map all 16 channels can be used
    const game = loadTemplateGame('sci0');
    const s = makeState(game, { sciVersion: SciVersion.V1_LATE, soundType: SciVersion.V1_LATE, resources });
    const driver = new MidiPlayer_Null(SciVersion.V1_LATE, { record: true });
    s.sound = createSound(s, { driver });
    const m = s.sound.music;
    const a = s.newObject(0x3000, { number: 207, loop: 1, priority: 1, vol: 127 });
    doSound(s, D1.Init, a);
    doSound(s, D1.Play, a, 0);
    const mapOf = () => m.getChannelMap().map((u, dev) => (u.song ? `${dev}:${u.channel}` : null)).filter(Boolean);
    assert.deepEqual(mapOf(), ['9:9', '15:3'], 'the fixed channel sits on its own number, the muted one is not mapped');
    // a script unmutes nothing here (the mute came from the resource), but it can mute channel 3 (1-based: 4)
    doSound(s, D1.SendMidi, a, 4, 0x4e, 1);
    s.sound.onTick();
    assert.deepEqual(mapOf(), ['9:9']);
    doSound(s, D1.SendMidi, a, 4, 0x4e, 0);
    s.sound.onTick();
    assert.deepEqual(mapOf(), ['9:9', '15:3']);

    // playBed: every channel keeps its own number
    const b = s.newObject(0x3100, { number: 208, loop: 1, priority: 5, vol: 127 });
    doSound(s, D1.Init, b);
    doSound(s, D1.Play, b, 1);
    assert.equal(m.getSlot(b).playBed, true);
    assert.deepEqual(m.getChannelMap().map((u, dev) => (u.song === m.getSlot(b) ? dev : -1)).filter((d) => d >= 0), [4]);
  });

  test('hold', () => {
    const resources = new Map();
    resources.set(soundKey(210), sci1Sound([
      melody(0, { count: 5, step: 10 }),
      { number: 15, events: [[10, 0xcf, 0x7f], [30, 0xbf, 0x52, 3], [40, 0xbf, 0x52, 5]], endTick: 50 },
    ]));
    const { s, driver } = sci1State({ resources });
    const obj = s.newObject(0x3000, { number: 210, loop: 1, priority: 1, vol: 127 });
    doSound(s, D1.Init, obj);
    doSound(s, D1.Play, obj, 0);
    doSound(s, D1.SetHold, obj, 3);
    const entry = s.sound.music.getSlot(obj);
    assert.equal(entry.hold, 3);
    const positions = [];
    for (let t = 1; t <= 75; t++) {
      s.tick();
      positions.push(entry.ticker);
    }
    // 1..29, then the hold marker at tick 30 sends it back to the loop point (10) each time
    assert.deepEqual(positions.slice(0, 29), Array.from({ length: 29 }, (_, i) => i + 1));
    assert.equal(positions[29], 10);
    assert.deepEqual(positions.slice(29, 49), Array.from({ length: 20 }, (_, i) => i + 10));
    assert.equal(positions[49], 10);
    assert.equal(s.get(obj, 'signal'), 0, 'the loop marker is no signal');
    assert.equal(s.get(obj, 'handle'), obj);
    // the notes of ticks 11..29 repeat every 20 ticks; the jump does not cut notes off
    const held = notes(driver).map(([t, , note]) => [t, note]);
    assert.deepEqual(held.slice(0, 7), [[0, 60], [10, 61], [20, 62], [30, 61], [40, 62], [50, 61], [60, 62]]);

    // Release the hold: the song runs on to its end (the other hold marker does not match)
    doSound(s, D1.SetHold, obj, 0);
    let t = 75;
    while (s.get(obj, 'handle') && t < 200) {
      s.tick();
      t++;
    }
    assert.equal(entry.hold, 0);
    assert.equal(t, 70 + 40, 'from the loop point at tick 70 another 40 ticks to the end');
    assert.equal(s.get(obj, 'signal'), SIGNAL_OFFSET);
  });

  test('fade, with and without stopping', () => {
    const resources = new Map();
    resources.set(soundKey(211), sci1Sound([melody(0, { count: 40, step: 10 })]));
    const { s, driver } = sci1State({ resources });
    const obj = s.newObject(0x3000, { number: 211, loop: 1, priority: 1, vol: 127 });
    doSound(s, D1.Init, obj);
    doSound(s, D1.Play, obj, 0);
    s.tick(10);
    driver.clear();
    // to volume 27 in steps of 10, one step every 2 + 1 ticks
    doSound(s, D1.Fade, obj, 27, 2, 10, 0);
    const vols = [];
    for (let t = 0; t < 40; t++) {
      s.tick();
      vols.push(s.get(obj, 'vol'));
    }
    assert.equal(vols[0], 117);
    assert.equal(vols[3], 107);
    assert.equal(vols.at(-1), 27);
    assert.equal(vols.indexOf(27), 9 * 3);
    assert.equal(s.get(obj, 'signal'), 0xfe, 'SCI1 late signals the end of a fade with 254');
    assert.equal(s.get(obj, 'handle'), obj, 'and plays on');
    // the channel volume (100) is scaled by the song volume on the device
    const sent = driver.midiEvents().filter(([, st, op1]) => st === 0xb8 && op1 === 7).map(([, , , v]) => v);
    assert.equal(sent[0], Math.trunc(100 * 117 / 127));
    assert.equal(sent.at(-1), Math.trunc(100 * 27 / 127));

    // the same volume again: ignored
    s.set(obj, 'signal', 0);
    doSound(s, D1.Fade, obj, 27, 2, 10, 0);
    s.tick(5);
    assert.equal(s.get(obj, 'signal'), 0);

    // fade out and stop
    doSound(s, D1.Fade, obj, 0, 1, 9, 1);
    let ticks = 0;
    while (s.get(obj, 'handle') && ticks < 100) {
      s.tick();
      ticks++;
    }
    assert.equal(ticks, 2 * 2 + 1);
    assert.equal(s.get(obj, 'vol'), 0);
    assert.equal(s.get(obj, 'signal'), SIGNAL_OFFSET);
    assert.equal(s.sound.music.getSlot(obj).status, kSoundStopped);
  });

  test('pause and resume one sound, and all sounds', () => {
    const resources = new Map();
    resources.set(soundKey(212), sci1Sound([melody(0, { count: 10, step: 10 })]));
    resources.set(soundKey(213), sci1Sound([melody(1, { count: 10, step: 10, base: 30 })]));
    const { s, driver } = sci1State({ resources });
    const a = s.newObject(0x3000, { number: 212, loop: 1, priority: 1, vol: 127 });
    const b = s.newObject(0x3100, { number: 213, loop: 1, priority: 1, vol: 127 });
    for (const obj of [a, b]) {
      doSound(s, D1.Init, obj);
      doSound(s, D1.Play, obj, 0);
    }
    const m = s.sound.music;
    s.tick(25);
    doSound(s, D1.Pause, a, 1);
    assert.equal(m.getSlot(a).status, kSoundPaused);
    assert.equal(m.getChannelMap().filter((u) => u.song === m.getSlot(a)).length, 0, 'a paused song gives up its channels');
    s.tick(10);
    assert.equal(m.getSlot(a).ticker, 25);
    assert.equal(m.getSlot(b).ticker, 35);
    doSound(s, D1.Pause, a, 1); // pauses count
    doSound(s, D1.Pause, a, 0);
    assert.equal(m.getSlot(a).status, kSoundPaused);
    doSound(s, D1.Pause, a, 0);
    assert.equal(m.getSlot(a).status, kSoundPlaying);
    driver.clear();
    s.tick(10);
    assert.equal(m.getSlot(a).ticker, 35);
    // the resumed song is back on a device channel with its patch, and plays its next note
    assert.ok(driver.midiEvents().some(([, st, op1]) => (st & 0xf0) === 0xc0 && op1 === 5));
    assert.deepEqual(notes(driver).filter(([, , note]) => note >= 60).map(([, , note]) => note), [63]);

    // everything
    doSound(s, D1.Pause, 0, 1);
    assert.equal(s.sound.isGlobalPauseActive(), true);
    assert.equal(m.getSlot(a).status, kSoundPaused);
    assert.equal(m.getSlot(b).status, kSoundPaused);
    s.tick(7);
    assert.equal(m.getSlot(b).ticker, 45);
    s.sound.pauseAll(true); // a menu on top
    s.sound.pauseAll(false);
    assert.equal(m.getSlot(b).status, kSoundPaused);
    doSound(s, D1.Pause, 0, 0);
    assert.equal(m.getSlot(a).status, kSoundPlaying);
    assert.equal(m.getSlot(b).status, kSoundPlaying);
    doSound(s, D1.Pause, 0, 0); // unpausing what is not paused does nothing
    assert.equal(s.sound.isGlobalPauseActive(), false);
    s.tick(65, [a, b]);
    assert.equal(s.get(a, 'handle'), 0);
    assert.equal(s.get(b, 'handle'), 0);
  });

  test('volume, priority, loop, update, reverb, sendMidi', () => {
    const resources = new Map();
    resources.set(soundKey(214), sci1Sound([
      melody(0, { count: 10, step: 10 }),
      // a control channel starts with a signal and the song's reverb, which is read ahead from there
      { number: 15, events: [[0, 0xcf, 0], [0, 0xbf, 0x50, 5]] },
    ]));
    const { s, driver } = sci1State({ resources });
    const obj = s.newObject(0x3000, { number: 214, loop: 1, priority: 1, vol: 127 });
    doSound(s, D1.Init, obj);
    const entry = s.sound.music.getSlot(obj);
    assert.equal(entry.reverb, 5, 'the default reverb is read ahead from the control channel');
    doSound(s, D1.Play, obj, 0);
    s.tick(2);
    assert.equal(driver.getReverb(), 5);
    assert.equal(doSound(s, D1.GlobalReverb), 5);
    driver.clear();
    doSound(s, D1.SetVolume, obj, 64);
    assert.equal(s.get(obj, 'vol'), 64);
    assert.equal(entry.volume, 64);
    s.sound.onTick();
    assert.deepEqual(driver.midiEvents(), [[2, 0xb8, 7, Math.trunc(100 * 64 / 127)]]);
    doSound(s, D1.SetVolume, obj, 500);
    assert.equal(s.get(obj, 'vol'), 127);

    doSound(s, D1.SetPriority, obj, 77);
    assert.equal(entry.priority, 77);
    assert.equal(entry.overridePriority, true);
    assert.equal(s.get(obj, 'flags') & 2, 2);
    doSound(s, D1.SetPriority, obj, -1);
    assert.equal(entry.overridePriority, false);
    assert.equal(s.get(obj, 'flags') & 2, 0);

    doSound(s, D1.SetLoop, obj, -1);
    assert.equal(s.get(obj, 'loop'), 0xffff);
    assert.equal(entry.loop, 0xffff);
    doSound(s, D1.SetLoop, obj, 1);
    assert.equal(entry.loop, 1);

    s.set(obj, 'loop', 3);
    s.set(obj, 'priority', 12);
    doSound(s, D1.Update, obj);
    assert.equal(entry.loop, 3);
    assert.equal(entry.priority, 12);

    // a controller, and the pitch wheel form of sendMidi (controller 255), to channel 1 (the song's channel 0)
    s.sound.onTick();
    driver.clear();
    doSound(s, D1.SendMidi, obj, 1, 1, 55);
    doSound(s, D1.SendMidi, obj, 1, 255, 0x100);
    doSound(s, D1.SendMidi, obj, 5, 1, 55); // a channel the song does not use: dropped
    s.sound.onTick();
    assert.deepEqual(driver.midiEvents().filter(([, st]) => st !== 0x98 && st !== 0x88),
      [[driver.tick - 1, 0xb8, 1, 55], [driver.tick - 1, 0xe8, 0x2100 & 0x7f, 0x2100 >> 7]]);

    assert.equal(doSound(s, D1.GetPolyphony), 9);
    assert.equal(doSound(s, D1.GetAudioCapability), 1);
    assert.equal(doSound(s, D1.MasterVolume, 5), 15);
    assert.equal(driver.getVolume(), 5);
    assert.equal(doSound(s, D1.Mute, 0), 1);
    assert.equal(doSound(s, 2), undefined);
    assert.equal(doSound(s, 13), undefined);
  });

  test('SCI1 early: its own numbering of the calls, playBed replaces the bed', () => {
    const resources = new Map();
    resources.set(soundKey(230), sci1Sound([melody(0, { count: 3 })]));
    resources.set(soundKey(231), sci1Sound([melody(1, { count: 3, base: 40 })]));
    const game = loadTemplateGame('sci0');
    const s = makeState(game, { sciVersion: SciVersion.V1_EARLY, soundType: SciVersion.V1_EARLY, resources });
    const driver = new MidiPlayer_Null(SciVersion.V1_EARLY, { record: true });
    s.sound = createSound(s, { driver });
    const a = s.newObject(0x3000, { number: 230, loop: 1, priority: 1, vol: 127 });
    const b = s.newObject(0x3100, { number: 231, loop: 1, priority: 1, vol: 127 });
    assert.equal(doSound(s, D1E.GetPolyphony), 9);
    doSound(s, D1E.Init, a);
    assert.equal(s.get(a, 'nodePtr'), a);
    doSound(s, D1E.Play, a, 1);
    assert.equal(s.get(a, 'handle'), a);
    doSound(s, D1E.SetHold, a, 0);
    for (let t = 0; t < 12; t++) {
      s.sound.onTick();
      doSound(s, D1E.UpdateCues, a);
    }
    assert.equal(s.get(a, 'frame'), 6);
    // another bed: the first one is stopped
    doSound(s, D1E.Init, b);
    doSound(s, D1E.Play, b, 1);
    assert.equal(s.sound.music.getSlot(a).status, kSoundStopped);
    assert.equal(s.sound.music.getSlot(b).status, kSoundPlaying);
    for (let t = 0; t < 30; t++) {
      s.sound.onTick();
      doSound(s, D1E.UpdateCues, b);
    }
    assert.equal(s.get(b, 'handle'), 0);
    assert.equal(s.get(b, 'signal'), SIGNAL_OFFSET);
    assert.equal(s.get(b, 'vol'), 127, 'SCI1 early does not write the volume back');
    doSound(s, D1E.Dispose, b);
    assert.equal(s.get(b, 'nodePtr'), 0);
    assert.equal(doSound(s, 15), undefined);
    assert.deepEqual(s.warnings, []);
  });

  test('a sound without a track for the device ends at once', () => {
    const resources = new Map();
    resources.set(soundKey(215), sci1Sound([melody(0)], [12])); // MT-32 only
    const { s } = sci1State({ resources });
    const obj = s.newObject(0x3000, { number: 215, loop: 1, priority: 1, vol: 127 });
    doSound(s, D1.Init, obj);
    doSound(s, D1.Play, obj, 0);
    assert.equal(s.get(obj, 'handle'), obj);
    s.tick();
    assert.equal(s.get(obj, 'handle'), 0);
    assert.equal(s.get(obj, 'signal'), SIGNAL_OFFSET);

    // no resource at all
    const none = s.newObject(0x3100, { number: 999, loop: 1, vol: 127 });
    doSound(s, D1.Init, none);
    assert.equal(s.get(none, 'nodePtr'), 0);
    doSound(s, D1.Play, none, 0);
    s.tick();
    assert.equal(s.get(none, 'handle'), 0);
  });

  test('the PCjr and PC speaker drivers play their own tracks', () => {
    const resources = new Map();
    const adlib = sci1Sound([melody(0, { base: 60 })], [0]);
    resources.set(soundKey(216), adlib);
    const { s: s1 } = sci1State({ resources, driver: new MidiPlayer_Null(SciVersion.V1_LATE, { emulate: 'pcjr', record: true }) });
    const obj = s1.newObject(0x3000, { number: 216, loop: 1, vol: 127 });
    doSound(s1, D1.Init, obj);
    assert.equal(s1.sound.music.getSlot(obj).pMidiParser, null, 'no PCjr track in this sound');
    assert.equal(doSound(s1, D1.GetPolyphony), 3);
    const { s: s2 } = sci1State({ resources });
    const obj2 = s2.newObject(0x3000, { number: 216, loop: 1, vol: 127 });
    doSound(s2, D1.Init, obj2);
    assert.ok(s2.sound.music.getSlot(obj2).pMidiParser);
  });
});

// ---- position: jumpToTick, save and restore --------------------------------------------------------

describe('position', () => {
  test('jumpToTick continues with the same stream', () => {
    const straight = sci0State();
    const a = straight.s.newObject(0x1000, { number: 2, loop: 1 });
    doSound(straight.s, D0.Init, a);
    doSound(straight.s, D0.Play, a);
    straight.s.tick(452);
    assert.equal(straight.s.get(a, 'state'), kSoundStopped);

    const { s, driver } = sci0State();
    const obj = s.newObject(0x1000, { number: 2, loop: 1 });
    doSound(s, D0.Init, obj);
    doSound(s, D0.Play, obj);
    s.tick(5);
    const parser = s.sound.music.getSlot(obj).pMidiParser;
    assert.equal(parser.jumpToTick(200), true);
    assert.equal(parser.getTick(), 200);
    driver.clear();
    const at = driver.tick;
    s.tick(252);
    assert.equal(s.get(obj, 'state'), kSoundStopped);
    // after the jump the events of tick 200 and on follow, as in the straight run
    const expected = notes(straight.driver).filter(([t]) => t >= 199).map(([t, ...rest]) => [Math.max(t - 199 + at - 1, at), ...rest]);
    assert.deepEqual(notes(driver), expected);
    assert.equal(parser.jumpToTick(100000), false, 'a tick beyond the end');
  });

  for (const saveAt of [100, 16, 1, 177 + 40]) {
    test(`SCI0: save at tick ${saveAt}, restore, same stream and same end`, () => {
      const a = sci0State();
      const obj = a.s.newObject(0x1000, { number: 1, loop: 2, priority: 0 });
      doSound(a.s, D0.Init, obj);
      doSound(a.s, D0.Play, obj);
      a.s.tick(saveAt);
      const saved = structuredClone(a.s.sound.saveState());
      const objects = cloneObjects(a.s.objects);
      const entryA = a.s.sound.music.getSlot(obj);
      assert.equal(saved.music.songs[0].ticker, entryA.ticker);
      a.driver.clear();
      const timelineA = [];
      for (let t = 0; t < 400; t++) {
        a.s.tick();
        timelineA.push([a.s.get(obj, 'state'), a.s.get(obj, 'signal'), a.s.get(obj, 'loop'), entryA.ticker]);
      }

      // a new engine state with the heap of the saved game
      const b = sci0State({ objects });
      b.s.sound.loadState(saved);
      const entryB = b.s.sound.music.getSlot(obj);
      assert.equal(entryB.status, kSoundPlaying);
      assert.equal(entryB.ticker, saved.music.songs[0].ticker);
      assert.equal(b.s.get(obj, 'state'), kSoundPlaying);
      const timelineB = [];
      for (let t = 0; t < 400; t++) {
        b.s.tick();
        timelineB.push([b.s.get(obj, 'state'), b.s.get(obj, 'signal'), b.s.get(obj, 'loop'), entryB.ticker]);
      }
      assert.deepEqual(timelineB, timelineA);
      assert.equal(timelineA.at(-1)[0], kSoundStopped);

      // The restore sets the driver up on the first tick; from then on the streams are the same
      const eventsA = a.driver.midiEvents().map(([t, ...rest]) => [t - saveAt, ...rest]);
      const eventsB = b.driver.midiEvents();
      const tail = (events) => events.filter(([t]) => t > 0);
      assert.deepEqual(tail(eventsB), tail(eventsA));
      assert.ok(tail(eventsA).length > 100);
      const first = (events) => events.filter(([t]) => t === 0).map((e) => e.join(','));
      const firstA = first(eventsA);
      assert.deepEqual(first(eventsB).slice(-firstA.length || first(eventsB).length), firstA,
        'the first tick ends with what the uninterrupted run plays');
      // the restored run starts no note twice: every note-on of the first tick is one of the straight run
      assert.deepEqual(first(notes(b.driver)), first(notes(a.driver).map(([t, ...rest]) => [t - saveAt, ...rest])));
    });
  }

  test('SCI1: save and restore two songs, one of them paused, with a hold and a fade going', () => {
    const resources = new Map();
    resources.set(soundKey(220), sci1Sound([
      melody(0, { count: 8, step: 10, poly: 2 }),
      melody(1, { count: 8, step: 10, base: 40 }),
      { number: 15, events: [[10, 0xcf, 0x7f], [35, 0xbf, 0x60, 0], [60, 0xbf, 0x52, 2]], endTick: 80 },
    ]));
    resources.set(soundKey(221), sci1Sound([melody(2, { count: 30, step: 7, base: 80 })]));
    const setup = () => {
      const st = sci1State({ resources });
      const x = st.s.newObject(0x3000, { number: 220, loop: 1, priority: 4, vol: 127 });
      const y = st.s.newObject(0x3100, { number: 221, loop: 1, priority: 2, vol: 100 });
      return { ...st, x, y };
    };
    const a = setup();
    for (const obj of [a.x, a.y]) {
      doSound(a.s, D1.Init, obj);
      doSound(a.s, D1.Play, obj, 0);
    }
    doSound(a.s, D1.SetHold, a.x, 2);
    a.s.tick(20);
    doSound(a.s, D1.Pause, a.y, 1);
    a.s.tick(20);
    doSound(a.s, D1.Fade, a.x, 60, 3, 5, 0);
    a.s.tick(7);
    const saved = structuredClone(a.s.sound.saveState());
    const objects = cloneObjects(a.s.objects);
    assert.deepEqual(saved.music.songs.map((song) => [song.soundObj, song.status, song.ticker]),
      [[a.x, kSoundPlaying, 47], [a.y, kSoundPaused, 20]]);

    const b = setup();
    for (const [k, v] of objects) b.s.objects.set(k, { ...v });
    b.s.sound.loadState(saved);
    doSound(b.s, D1.SetHold, b.x, 2); // (the Sound class sets the hold again after a restore)

    const run = (st) => {
      st.driver.clear();
      const base = st.driver.tick;
      const timeline = [];
      for (let t = 0; t < 240; t++) {
        if (t === 30) doSound(st.s, D1.Pause, st.y, 0);
        if (t === 60) doSound(st.s, D1.SetHold, st.x, 0);
        st.s.tick();
        timeline.push([st.s.get(st.x, 'handle'), st.s.get(st.x, 'signal'), st.s.get(st.x, 'vol'), st.s.get(st.x, 'dataInc'),
          st.s.get(st.y, 'handle'), st.s.get(st.y, 'signal'),
          st.s.sound.music.getSlot(st.x).ticker, st.s.sound.music.getSlot(st.y).ticker]);
      }
      return { timeline, events: st.driver.midiEvents().map(([t, ...rest]) => [t - base, ...rest]) };
    };
    const ra = run(a);
    const rb = run(b);
    assert.deepEqual(rb.timeline, ra.timeline);
    assert.equal(ra.timeline.at(-1)[0], 0);
    assert.equal(ra.timeline.at(-1)[4], 0);
    assert.equal(ra.timeline[0][3], 1, 'the cue before the save is not counted again');
    const tail = (events) => events.filter(([t]) => t > 0);
    assert.deepEqual(tail(rb.events), tail(ra.events));
    assert.ok(tail(ra.events).length > 40);
  });

  test('speech, lip-sync and a playing sample carry on after a restore', () => {
    const resources = new Map();
    resources.set(`${ResourceType.Sync}:7`, Uint8Array.from([10, 0, 1, 0, 20, 0, 2, 0, 30, 0, 3, 0, 0xff, 0xff]));
    const a = sci1State({ resources });
    const talker = a.s.newObject(0x4000, { syncCue: 0, syncTime: 0 });
    assert.equal(doAudio(a.s, 2, 110, 2, 1, 0, 1), 84);
    doAudio(a.s, 8, 100);
    doSync(a.s, 0, talker, 7);
    doSync(a.s, 1, talker);
    for (let t = 0; t < 30; t++) a.s.sound.onTick();
    const saved = structuredClone(a.s.sound.saveState());
    assert.deepEqual(saved.audio.current, { module: 110, number: 0x02010001, ticks: 30, paused: false });

    const b = sci1State({ resources, objects: cloneObjects(a.s.objects) });
    assert.equal(doAudio(b.s, 6), 0xffff);
    b.s.sound.loadState(saved);
    assert.equal(doAudio(b.s, 6), 30);
    assert.equal(doAudio(b.s, 13), 1);
    assert.equal(b.s.sound.mixer.getVolumeForSoundType(SoundType.Speech), 200);
    for (const st of [a, b]) {
      doSync(st.s, 1, talker);
      assert.deepEqual([st.s.get(talker, 'syncTime'), st.s.get(talker, 'syncCue')], [20, 2]);
      let t = 30;
      while (doAudio(st.s, 6) !== 0xffff && t < 500) {
        st.s.sound.onTick();
        t++;
      }
      assert.equal(t, Math.ceil(31044 * 60 / 22050));
    }

    // a sample started through a sound object
    const c = sci1State();
    const obj = c.s.newObject(0x3000, { number: 1, loop: 1, vol: 127 });
    doSound(c.s, D1.Init, obj);
    doSound(c.s, D1.Play, obj, 0);
    c.s.tick(100);
    const saved2 = structuredClone(c.s.sound.saveState());
    assert.equal(saved2.music.songs[0].sampleTicks, 100);
    const d = sci1State({ objects: cloneObjects(c.s.objects) });
    d.s.sound.loadState(saved2);
    assert.equal(d.s.sound.isDigitalSamplePlaying(), true);
    assert.equal(doAudio(d.s, 13), 1, 'the restore is not another play');
    for (const st of [c, d]) {
      let t = 100;
      while (st.s.get(obj, 'handle') && t < 1000) {
        st.s.tick();
        t++;
      }
      assert.equal(t, Math.ceil(46719 * 60 / 11025));
      assert.equal(st.s.get(obj, 'signal'), SIGNAL_OFFSET);
    }
  });

  test('the saved state is plain data; sound on/off and master volume come back', () => {
    const { s } = sci0State();
    const obj = s.newObject(0x1000, { number: 1, loop: 1 });
    doSound(s, D0.Init, obj);
    doSound(s, D0.MasterVolume, 6);
    doSound(s, D0.Mute, 0);
    const state = s.sound.saveState();
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
    const b = sci0State({ objects: cloneObjects(s.objects) });
    b.s.sound.loadState(structuredClone(state));
    assert.equal(doSound(b.s, D0.MasterVolume), 6);
    assert.equal(doSound(b.s, D0.Mute), 0);
    assert.equal(b.s.sound.music.getSlot(obj).status, kSoundStopped);
    assert.ok(b.s.sound.music.getSlot(obj).pMidiParser, 'the song is loaded again');
    // saving while everything is paused keeps the songs playing in the saved game
    const c = sci0State();
    const o = c.s.newObject(0x1000, { number: 1, loop: 1 });
    doSound(c.s, D0.Init, o);
    doSound(c.s, D0.Play, o);
    c.s.tick(10);
    c.s.sound.pauseAll(true);
    assert.equal(c.s.sound.saveState().music.songs[0].status, kSoundPlaying);
    assert.equal(c.s.sound.music.getSlot(o).status, kSoundPaused);
    c.s.sound.pauseAll(false);
    c.s.tick(167);
    assert.equal(c.s.get(o, 'state'), kSoundStopped);
  });
});

// ---- the OPL emulator and the drivers ------------------------------------------------------------

/** Sets up OPL channel 0 as a plain sustained sine at about 440 Hz (block 4, f-number 580). */
function oplSine(opl) {
  opl.writeReg(0x01, 0x20); // wave select enable
  opl.writeReg(0x20, 0x21); // modulator: sustained, multiple 1
  opl.writeReg(0x40, 0x3f); // modulator off
  opl.writeReg(0x60, 0xf0);
  opl.writeReg(0x80, 0x0f);
  opl.writeReg(0x23, 0x21); // carrier: sustained, multiple 1
  opl.writeReg(0x43, 0x08); // carrier level
  opl.writeReg(0x63, 0xf4); // fast attack, slow decay
  opl.writeReg(0x83, 0x28); // sustain level 2, release rate 8
  opl.writeReg(0xc0, 0x00); // FM, no feedback
  opl.writeReg(0xa0, 580 & 0xff);
  opl.writeReg(0xb0, 0x20 | (4 << 2) | (580 >> 8)); // key on
}

const peakOf = (samples) => samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const risingEdges = (samples) => {
  let n = 0;
  for (let i = 1; i < samples.length; i++) if (samples[i - 1] <= 0 && samples[i] > 0) n++;
  return n;
};

describe('OPL emulator', () => {
  test('a note sounds, does not clip, and is silent after key off and release', () => {
    const opl = new OPL(44100);
    opl.init();
    const silence = new Int16Array(1000);
    opl.generateSamples(silence, 1000);
    assert.equal(peakOf(silence), 0);

    oplSine(opl);
    const tone = new Int16Array(44100);
    opl.generateSamples(tone, tone.length);
    const peak = peakOf(tone);
    assert.ok(peak > 2000, `audible (peak ${peak})`);
    assert.ok(peak < 32000, `not clipping (peak ${peak})`);
    const cycles = risingEdges(tone);
    assert.ok(Math.abs(cycles - 440) <= 3, `about 440 Hz (${cycles} cycles in a second)`);

    opl.writeReg(0xb0, (4 << 2) | (580 >> 8)); // key off
    const release = new Int16Array(44100 * 2);
    opl.generateSamples(release, release.length);
    assert.ok(peakOf(release.subarray(0, 200)) > 100, 'the release starts from the sustained level');
    assert.equal(peakOf(release.subarray(44100)), 0, 'silent after the release');
    // the level falls during the release
    assert.ok(peakOf(release.subarray(0, 2000)) > peakOf(release.subarray(8000, 10000)));
  });

  test('the same register writes give the same samples', () => {
    const render = () => {
      const opl = new OPL(22050);
      opl.init();
      oplSine(opl);
      opl.writeReg(0xbd, 0xc0); // deep tremolo and vibrato
      opl.writeReg(0x23, 0xe1);
      opl.writeReg(0xc0, 0x0a); // feedback
      opl.writeReg(0x40, 0x10);
      const out = new Int16Array(8000);
      opl.generateSamples(out, 4000);
      opl.writeReg(0xbd, 0xff); // rhythm mode with every drum keyed on
      opl.generateSamples(out, 4000, 4000);
      return out;
    };
    const a = render();
    const b = render();
    assert.deepEqual(a, b);
    assert.ok(peakOf(a) > 1000);
    assert.ok(peakOf(a.subarray(4000)) > 1000);
  });

  test('wave select, feedback, tremolo and vibrato change the sound', () => {
    const render = (extra) => {
      const opl = new OPL(44100);
      opl.init();
      oplSine(opl);
      extra(opl);
      const out = new Int16Array(44100);
      opl.generateSamples(out, out.length);
      return out;
    };
    const sine = render(() => {});
    const min = (a) => a.reduce((m, v) => Math.min(m, v), 0);
    // waveform 1: the negative half is flat
    const half = render((opl) => opl.writeReg(0xe3, 1));
    assert.ok(min(sine) < -2000);
    assert.equal(min(half.subarray(1000)), 0);
    assert.ok(peakOf(half) > 2000);
    // waveform 2: rectified sine, twice the zero-free humps; waveform 3: quarter sines
    const abs = render((opl) => opl.writeReg(0xe3, 2));
    assert.equal(min(abs.subarray(1000)), 0);
    assert.notDeepEqual(abs, half);
    const quarter = render((opl) => opl.writeReg(0xe3, 3));
    assert.notDeepEqual(quarter, abs);
    // without wave select enabled the register is ignored
    const ignored = render((opl) => { opl.writeReg(0x01, 0); opl.writeReg(0xe3, 1); });
    assert.deepEqual(ignored, sine);
    // modulation: an audible modulator changes the waveform (FM), feedback changes it again
    const fm = render((opl) => opl.writeReg(0x40, 0x10));
    assert.notDeepEqual(fm, sine);
    const fb = render((opl) => { opl.writeReg(0x40, 0x10); opl.writeReg(0xc0, 0x0e); });
    assert.notDeepEqual(fb, fm);
    // additive connection: both operators are heard
    const add = render((opl) => { opl.writeReg(0x40, 0x08); opl.writeReg(0xc0, 0x01); });
    assert.ok(peakOf(add) > peakOf(sine) * 1.5);
    // tremolo makes the level wobble: the peak of short windows varies
    const trem = render((opl) => { opl.writeReg(0x23, 0xa1); opl.writeReg(0xbd, 0x80); });
    const windows = (a) => Array.from({ length: 20 }, (_, i) => peakOf(a.subarray(20000 + i * 1000, 21000 + i * 1000)));
    const spread = (w) => Math.max(...w) - Math.min(...w);
    assert.ok(spread(windows(trem)) > spread(windows(sine)) + 200);
    // vibrato changes the pitch over time: the samples differ, the level does not
    const vib = render((opl) => { opl.writeReg(0x23, 0x61); opl.writeReg(0xbd, 0x40); });
    assert.notDeepEqual(vib, sine);
    assert.ok(Math.abs(peakOf(vib) - peakOf(sine)) < 300);
    // total level and key scale level attenuate
    const quiet = render((opl) => opl.writeReg(0x43, 0x20));
    assert.ok(peakOf(quiet) < peakOf(sine) / 4);
    const ksl = render((opl) => opl.writeReg(0x43, 0xc8));
    assert.ok(peakOf(ksl) < peakOf(sine));
  });

  test('the sample rate can change: same pitch, registers kept', () => {
    const opl = new OPL(44100);
    opl.init();
    oplSine(opl);
    opl.setSampleRate(22050);
    assert.equal(opl.registers[0xa0], 580 & 0xff);
    const out = new Int16Array(22050);
    opl.generateSamples(out, out.length);
    assert.ok(Math.abs(risingEdges(out) - 440) <= 3);
    assert.ok(peakOf(out) > 2000);
  });
});

describe('AdLib driver', () => {
  test('register writes of a note on and a note off (SCI0, patch.003 of the template)', () => {
    const game = loadTemplateGame('sci0');
    const patch = game.get(ResourceType.Patch, 3).data;
    assert.equal(patch.length, 2690);
    // instrument 1 of the template's sound bank
    assert.deepEqual([...patch.subarray(28, 56)], [0, 3, 7, 15, 15, 0, 7, 15, 0, 0, 0, 1, 0, 0, 0, 38, 15, 7, 0, 8, 15, 0, 0, 0, 1, 0, 0, 0]);
    const player = new MidiPlayer_AdLib(SciVersion.V0_LATE);
    assert.equal(player.open({ find: (t, n) => game.get(t, n)?.data ?? null }), 0);
    assert.equal(player.getPlayId(), 0x04);
    assert.equal(player.getPolyphony(), 9);
    assert.equal(player.getLastChannel(), 15);
    // opening: rhythm mode off, wave select on
    assert.equal(player.opl.registers[0xbd], 0);
    assert.equal(player.opl.registers[0x01], 0x20);
    const writes = [];
    player.opl.onWrite = (reg, value) => writes.push([reg, value]);

    // The SCI0 header gives channel 0 one voice on the AdLib card
    const header = new Uint8Array(0x21);
    header[1] = 1;
    header[2] = 0x04;
    player.initTrack(header);
    player.send(0xc0, 1, 0);
    assert.deepEqual(writes, [], 'a program change alone writes nothing');
    player.send(0x90, 60, 100);
    assert.deepEqual(writes, [
      // modulator (operator 0 of voice 0)
      [0x40, 0x00], [0x60, 0xf7], [0x80, 0xff], [0x20, 0x13], [0xe0, 0x00],
      // carrier
      [0x43, 0x00], [0x63, 0xf8], [0x83, 0x7f], [0x23, 0x10], [0xe3, 0x00],
      // feedback 7, additive
      [0xc0, 0x0f],
      // middle C: f-number 0x157, octave 4, key on
      [0xa0, 0x57], [0xb0, 0x31],
      // levels of both operators (additive), full volume
      [0x43, 0x00], [0x40, 0x00],
    ]);
    writes.length = 0;
    player.send(0x80, 60, 0);
    assert.deepEqual(writes, [[0xa0, 0x57], [0xb0, 0x11], [0x43, 0x00], [0x40, 0x00]]);

    // the same patch again: only the note is written; master volume lowers the level
    writes.length = 0;
    player.setVolume(6);
    player.send(0x90, 72, 100);
    assert.deepEqual(writes, [[0xa0, 0x57], [0xb0, 0x35], [0x43, 63 - Math.trunc(9 * 63 / 15)], [0x40, 63 - Math.trunc(9 * 63 / 15)]]);
    // pitch wheel up: the next of the 4 steps per semitone
    writes.length = 0;
    player.send(0xe0, 0, 0x40 + 2);
    assert.deepEqual(writes.slice(0, 2), [[0xa0, 0x5c], [0xb0, 0x35]]);
    // a channel without voices plays nothing
    writes.length = 0;
    player.send(0x91, 60, 100);
    assert.deepEqual(writes, []);
    // sound off: levels go to silence
    player.playSwitch(false);
    assert.deepEqual(writes.filter(([reg]) => reg === 0x43).at(-1), [0x43, 63]);
  });

  test('a note renders audio; silent again after note off', () => {
    const game = loadTemplateGame('sci0');
    const player = new MidiPlayer_AdLib(SciVersion.V0_LATE);
    player.setSampleRate(22050);
    player.open({ find: (t, n) => game.get(t, n)?.data ?? null });
    const header = new Uint8Array(0x21);
    header[1] = 2;
    header[2] = 0x04;
    player.initTrack(header);
    player.send(0xc0, 1, 0);
    player.send(0x90, 57, 127); // A below middle C: 220 Hz
    const on = new Int16Array(11025);
    player.generateSamples(on, on.length);
    assert.ok(peakOf(on) > 1000 && peakOf(on) < 32767, `peak ${peakOf(on)}`);
    assert.ok(on.every((v) => Number.isFinite(v)));
    player.send(0x80, 57, 0);
    const off = new Int16Array(22050 * 3);
    player.generateSamples(off, off.length);
    assert.equal(peakOf(off.subarray(22050 * 2)), 0);
  });

  test('SCI1.1: the big patch has a rhythm key map; voices follow the channel\'s patch', () => {
    const game = loadTemplateGame('sci11');
    const player = new MidiPlayer_AdLib(SciVersion.V1_LATE);
    assert.equal(player.open({ find: (t, n) => game.get(t, n)?.data ?? null }), 0);
    assert.equal(player.getPlayId(), 0);
    assert.equal(player.getLastChannel(), 8);
    const writes = [];
    player.opl.onWrite = (reg, value) => writes.push([reg, value]);
    player.send(0xb0, 0x4b, 2);
    player.send(0xc0, 10, 0);
    player.send(0x90, 60, 100);
    player.send(0x90, 64, 100);
    player.send(0x99, 36, 100); // a rhythm key: its own instrument and note
    const keyOns = writes.filter(([reg, value]) => reg >= 0xb0 && reg <= 0xb8 && (value & 0x20));
    assert.equal(keyOns.length, 3);
    assert.equal(new Set(keyOns.map(([reg]) => reg)).size, 3, 'three voices');
    player.send(0xb0, 0x7b, 0);
    const keyOffs = writes.filter(([reg, value]) => reg >= 0xb0 && reg <= 0xb8 && !(value & 0x20));
    assert.equal(keyOffs.length, 2);
  });

  test('without patch.003 the game runs on a silent device', () => {
    const game = loadTemplateGame('sci0');
    const s = makeState(game, { sciVersion: SciVersion.V0_LATE, soundType: SciVersion.V0_LATE });
    s.resMan = { ...s.resMan, game: undefined, find: (t, n) => (t === ResourceType.Patch ? null : game.get(t, n)?.data ?? null) };
    s.sound = createSound(s, { driver: 'adlib' });
    assert.equal(s.sound.musicType, 'none');
    assert.equal(s.warnings.length, 1);
    assert.match(s.warnings[0], /patch 3/);
    const obj = s.newObject(0x1000, { number: 1, loop: 1 });
    doSound(s, D0.Init, obj);
    doSound(s, D0.Play, obj);
    for (let t = 0; t < 177; t++) {
      s.sound.onTick();
      s.sound.updateSci0Cues();
    }
    assert.equal(s.get(obj, 'state'), kSoundStopped);
    assert.throws(() => createSound(s, { driver: 'gravis' }), /Unknown sound driver/);
  });
});

describe('PCjr and PC speaker drivers', () => {
  const header = () => {
    const h = new Uint8Array(0x21);
    h[1] = 1;
    h[2] = 0x10 | 0x20;
    h[3] = 1;
    h[4] = 0x10;
    return h;
  };

  test('PCjr: square waves at the note\'s pitch, with a release', () => {
    const player = new MidiPlayer_PCJr(SciVersion.V0_LATE);
    player.setSampleRate(44100);
    assert.equal(player.open({ find: () => null }), 0);
    assert.equal(player.getPlayId(), 0x10);
    assert.equal(player.getPolyphony(), 3);
    player.initTrack(header());
    player.send(0x90, 69, 127); // A4
    const out = new Int16Array(44100);
    player.generateSamples(out, out.length);
    assert.ok(Math.abs(risingEdges(out) - 440) <= 2, `${risingEdges(out)} cycles`);
    const peak = peakOf(out);
    assert.ok(peak > 3000 && peak <= 10922, `one voice of three (peak ${peak})`);
    // two voices add up
    player.send(0x91, 76, 127);
    player.generateSamples(out, out.length);
    assert.ok(peakOf(out) > peak * 1.5);
    assert.ok(peakOf(out) < 32767);
    // note off: the release envelope runs on the driver's timer and ends in silence
    player.send(0x80, 69, 0);
    player.send(0x81, 76, 0);
    for (let i = 0; i < 30; i++) player.onTimer();
    player.generateSamples(out, out.length);
    assert.equal(peakOf(out), 0);
    // master volume
    player.send(0x90, 69, 127);
    player.setVolume(5);
    player.generateSamples(out, 1000);
    assert.ok(peakOf(out.subarray(0, 1000)) < peak / 2);
    assert.equal(player.getVolume(), 5);
  });

  test('PC speaker: one voice, the newest note', () => {
    const player = new MidiPlayer_PCSpeaker(SciVersion.V0_LATE);
    player.setSampleRate(22050);
    assert.equal(player.open({ find: () => null }), 0);
    assert.equal(player.getPlayId(), 0x20);
    assert.equal(player.getPolyphony(), 1);
    player.initTrack(header());
    player.send(0x90, 57, 100);
    player.send(0x90, 69, 100);
    const out = new Int16Array(22050);
    player.generateSamples(out, out.length);
    assert.ok(Math.abs(risingEdges(out) - 440) <= 2);
    player.send(0x91, 60, 100); // channel 1 has no speaker voice
    player.send(0x80, 69, 0);
    player.generateSamples(out, out.length);
    assert.equal(peakOf(out), 0);
  });

  test('PCjr SCI1: instruments of patch 101, voices assigned by the song', () => {
    const game = loadTemplateGame('sci11');
    const player = new MidiPlayer_PCJr(SciVersion.V1_LATE);
    player.setSampleRate(22050);
    assert.equal(player.open({ find: (t, n) => game.get(t, n)?.data ?? null }), 0);
    assert.equal(player.getPlayId(), 0x13);
    const out = new Int16Array(22050);
    player.send(0x90, 69, 100);
    player.generateSamples(out, 2000);
    assert.equal(peakOf(out.subarray(0, 2000)), 0, 'no voice assigned yet');
    player.send(0xb0, 0x4b, 2);
    player.send(0xb0, 7, 127);
    player.send(0xc0, 0, 0);
    player.send(0x90, 69, 100);
    player.onTimer();
    player.generateSamples(out, out.length);
    assert.ok(peakOf(out) > 1000, `peak ${peakOf(out)}`);
    assert.ok(Math.abs(risingEdges(out) - 440) <= 3);
    player.send(0xb0, 0x7b, 0);
    player.generateSamples(out, out.length);
    assert.equal(peakOf(out), 0);
    // without the patch the driver cannot open
    assert.notEqual(new MidiPlayer_PCJr(SciVersion.V1_LATE).open({ find: () => null }), 0);
  });

  test('a SCI0 song through the PCjr driver', () => {
    const chunks = [];
    const output = new BufferOutput({ sampleRate: 11025, onChunk: (c) => chunks.push(c) });
    const { s } = sci0State({ driver: 'pcjr', output });
    assert.equal(s.sound.musicType, 'pcjr');
    assert.equal(doSound(s, D0.GetPolyphony), 3);
    const obj = s.newObject(0x1000, { number: 1, loop: 1 });
    doSound(s, D0.Init, obj);
    doSound(s, D0.Play, obj);
    s.tick(177);
    assert.equal(s.get(obj, 'state'), kSoundStopped);
    const peak = Math.max(...chunks.map((c) => peakOf(c)));
    assert.ok(peak > 0.05 && peak <= 1, `peak ${peak}`);
  });
});

// ---- digital audio ------------------------------------------------------------------------------

describe('kDoAudio and kDoSync', () => {
  test('a numbered clip plays; its position follows the engine clock', () => {
    const { s } = sci1State();
    assert.equal(doAudio(s, 9), 1, 'SCI1.1: digital audio is there');
    assert.equal(doAudio(s, 6), 0xffff, 'nothing playing: -1');
    assert.equal(doAudio(s, 13), 0);
    // clip 1 of the template: 46719 samples at 11025 Hz
    const length = doAudio(s, 2, 1);
    assert.equal(length, Math.floor(Math.floor(46719 * 1000 / 11025) * 60 / 1000));
    assert.equal(doAudio(s, 13), 1, 'the play counter');
    assert.equal(doAudio(s, 6), 0);
    for (let t = 1; t <= 100; t++) {
      s.sound.onTick();
      assert.equal(doAudio(s, 6), t);
    }
    doAudio(s, 4); // pause
    for (let t = 0; t < 50; t++) s.sound.onTick();
    assert.equal(doAudio(s, 6), 100);
    doAudio(s, 5); // resume
    let t = 100;
    while (doAudio(s, 6) !== 0xffff && t < 1000) {
      s.sound.onTick();
      t++;
    }
    assert.equal(t, Math.ceil(46719 * 60 / 11025), 'the clip ends when its last sample was played');

    // wPlay loads without starting: position 0 until it is played
    assert.equal(doAudio(s, 1, 1), length);
    assert.equal(doAudio(s, 6), 0);
    assert.equal(doAudio(s, 13), 1);
    assert.equal(doAudio(s, 2, 1), length);
    s.sound.onTick();
    assert.equal(doAudio(s, 6), 1);
    doAudio(s, 3); // stop
    assert.equal(doAudio(s, 6), 0xffff);
    // a clip that is not there
    assert.equal(doAudio(s, 2, 4711), 0);
    assert.ok(s.warnings.some((w) => /4711/.test(w)));
    assert.equal(doAudio(s, 2, 1, 2, 3), 0, 'an unknown number of arguments');
    assert.equal(doAudio(s, 12), 1);
    assert.equal(doAudio(s, 7, 22050), undefined);
    assert.equal(s.sound.audio.getAudioRate(), 22050);
  });

  test('speech (module, noun, verb, condition, sequence), volume, and the sound in the output', () => {
    const chunks = [];
    const output = new BufferOutput({ sampleRate: 22050, onChunk: (c) => chunks.push(c) });
    const { s } = sci1State({ output });
    // 110: 2, 1, 0, 1 of the template: 31044 samples at 22050 Hz
    const length = doAudio(s, 2, 110, 2, 1, 0, 1);
    assert.equal(length, 84);
    for (let t = 0; t < 30; t++) s.sound.onTick();
    const loud = Math.max(...chunks.map((c) => peakOf(c)));
    assert.ok(loud > 0.02 && loud <= 1, `peak ${loud}`);
    chunks.length = 0;
    doAudio(s, 8, 0); // speech volume 0
    assert.equal(s.sound.mixer.getVolumeForSoundType(SoundType.Speech), 0);
    for (let t = 0; t < 30; t++) s.sound.onTick();
    assert.equal(Math.max(...chunks.map((c) => peakOf(c))), 0);
    assert.equal(doAudio(s, 6), 60);
    doAudio(s, 8, 127);
    for (let t = 0; t < 25; t++) s.sound.onTick();
    assert.equal(doAudio(s, 6), 0xffff);
    assert.equal(doAudio(s, 2, 110, 9, 9, 9, 9), 0);

    // kResCheck's questions
    assert.equal(s.sound.audioResCheck(18, [110, 2, 1, 0, 1]), true);
    assert.equal(s.sound.audioResCheck(18, [110, 2, 1, 0, 2]), false);
    assert.equal(s.sound.audioResCheck(19, [110, 2, 1, 0, 1]), false, 'the template clip has no lip-sync data');
    assert.equal(s.sound.audioResCheck(ResourceType.Audio, [1]), true);
    assert.equal(s.sound.audioResCheck(ResourceType.Audio, [2]), false);
    assert.equal(s.sound.getSoundResourceType(1), ResourceType.Audio);
    assert.equal(s.sound.getSoundResourceType(1000), ResourceType.Sound);
  });

  test('SCI1.1: a sound object whose number is an audio clip plays the clip', () => {
    const { s } = sci1State();
    const obj = s.newObject(0x3000, { number: 1, loop: 1, vol: 127 });
    doSound(s, D1.Init, obj);
    const entry = s.sound.music.getSlot(obj);
    assert.equal(entry.isSample, true);
    assert.equal(s.get(obj, 'nodePtr'), obj);
    doSound(s, D1.Play, obj, 0);
    assert.equal(s.get(obj, 'handle'), obj);
    assert.equal(doAudio(s, 13), 1, 'a sample started by kDoSound counts as a play');
    assert.equal(doAudio(s, 6), 1, 'kDoAudio sees that a sample is playing');
    let t = 0;
    while (s.get(obj, 'handle') && t < 1000) {
      s.tick();
      t++;
      if (t === 120) {
        assert.equal(s.get(obj, 'sec'), 2);
        assert.equal(entry.ticker, 120);
      }
    }
    assert.equal(t, Math.ceil(46719 * 60 / 11025));
    assert.equal(s.get(obj, 'signal'), SIGNAL_OFFSET);
    assert.equal(doAudio(s, 6), 0xffff);

    // kDoAudio play stops a sample that kDoSound started (one sample at a time)
    doSound(s, D1.Play, obj, 0);
    s.tick(5);
    assert.equal(s.sound.isDigitalSamplePlaying(), true);
    doAudio(s, 2, 110, 2, 1, 0, 1);
    assert.equal(s.sound.isDigitalSamplePlaying(), false);
    s.tick();
    assert.equal(s.get(obj, 'handle'), obj, 'the speech is still playing, so the sound object is not done');
    s.tick(84);
    assert.equal(s.get(obj, 'handle'), 0);

    // a looping sample counts its rounds down
    s.set(obj, 'loop', 3);
    doSound(s, D1.Play, obj, 0);
    const round = Math.ceil(46719 * 60 / 11025);
    s.tick(round + 5);
    assert.equal(entry.loop, 2);
    assert.equal(s.get(obj, 'handle'), obj);
    doSound(s, D1.Pause, obj, 1);
    assert.equal(entry.status, kSoundPaused);
    s.tick(50);
    doSound(s, D1.Pause, obj, 0);
    s.tick(round * 2);
    assert.equal(s.get(obj, 'handle'), 0);

    // with the digital versions switched off a sound without a Sound resource still uses the clip
    const { s: s2 } = sci1State();
    s2.sound.dispose();
    s2.sound = createSound(s2, { driver: 'none', preferDigitalSfx: false });
    const o2 = s2.newObject(0x3000, { number: 1, loop: 1, vol: 127 });
    doSound(s2, D1.Init, o2);
    assert.equal(s2.sound.music.getSlot(o2).isSample, true);
    assert.equal(s2.sound.getSoundResourceType(1), ResourceType.Sound);
  });

  test('kDoSync steps through a Sync resource', () => {
    const resources = new Map();
    resources.set(`${ResourceType.Sync}:7`, Uint8Array.from([10, 0, 1, 0, 0x2c, 1, 2, 0, 0xff, 0xff]));
    const { s } = sci1State({ resources });
    const obj = s.newObject(0x4000, { syncCue: 5, syncTime: 5 });
    assert.equal(doSync(s, 0, obj, 7), undefined);
    assert.equal(s.get(obj, 'syncCue'), 0);
    doSync(s, 1, obj);
    assert.deepEqual([s.get(obj, 'syncTime'), s.get(obj, 'syncCue')], [10, 1]);
    doSync(s, 1, obj);
    assert.deepEqual([s.get(obj, 'syncTime'), s.get(obj, 'syncCue')], [300, 2]);
    doSync(s, 1, obj);
    assert.deepEqual([s.get(obj, 'syncTime'), s.get(obj, 'syncCue')], [0xffff, 0xffff], 'the end of the list');
    doSync(s, 1, obj);
    assert.deepEqual([s.get(obj, 'syncTime'), s.get(obj, 'syncCue')], [0xffff, 0xffff]);
    doSync(s, 2);
    // a resource that is not there: the scripts are told to stop syncing
    s.set(obj, 'syncCue', 3);
    doSync(s, 0, obj, 99);
    assert.equal(s.get(obj, 'syncCue'), 0xffff);
    doSync(s, 0, obj, 110, 2, 1, 0, 1); // the template's speech clip has no lip-sync data
    assert.equal(s.get(obj, 'syncCue'), 0xffff);
    // lip-sync data in front of a clip in the audio volume: asked of the resource manager when it offers it
    s.resMan.findSync36 = (module, noun, verb, cond, seq) => (module === 110 && noun === 2 && verb === 1 && cond === 0 && seq === 1
      ? Uint8Array.from([4, 0, 9, 0, 0xff, 0xff]) : null);
    doSync(s, 0, obj, 110, 2, 1, 0, 1);
    assert.equal(s.get(obj, 'syncCue'), 0);
    doSync(s, 1, obj);
    assert.deepEqual([s.get(obj, 'syncTime'), s.get(obj, 'syncCue')], [4, 9]);
    assert.equal(s.sound.audioResCheck(19, [110, 2, 1, 0, 1]), true);
  });

  test('CD audio: there is no CD', () => {
    const { s } = sci1State();
    assert.equal(doAudio(s, 10, 10), 1, 'init');
    assert.equal(doAudio(s, 10, 2, 3, 0, 60), 0, 'a track cannot be played');
    assert.equal(doAudio(s, 10, 6), 0xffff);
    assert.equal(doAudio(s, 10, 3), 1);
    assert.equal(soundKernels.DoCdAudio(s, [4]), undefined);
  });
});

// ---- outputs -------------------------------------------------------------------------------------

describe('outputs', () => {
  test('every tick renders sampleRate / 60 seconds, without drift', () => {
    for (const rate of [44100, 48000, 22050, 11025, 8000]) {
      const sizes = [];
      const output = new BufferOutput({ sampleRate: rate, onChunk: (c) => sizes.push(c.length) });
      const mixer = new SoundMixer();
      for (let t = 0; t < 600; t++) output.tick(mixer);
      assert.equal(sizes.reduce((a, b) => a + b, 0), rate * 10, `${rate} Hz`);
      assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1);
      assert.equal(mixer.ticks, 600);
    }
  });

  test('the mixer: samples advance by ticks, loop, pause, volumes', () => {
    const mixer = new SoundMixer();
    const stream = { data: Uint8Array.from({ length: 1000 }, (_, i) => (i % 2 ? 255 : 0)), rate: 6000 };
    const h = mixer.playStream(SoundType.SFX, stream);
    assert.ok(h > 0);
    assert.equal(mixer.isSoundHandleActive(h), true);
    const out = new Float32Array(100);
    mixer.renderTick(out, 100); // 100 samples of 6000 Hz in one tick, rendered 1:1
    assert.ok(Math.abs(out[0] + 1) < 1e-6 && Math.abs(out[1] - 127 / 128) < 1e-6);
    assert.equal(mixer.getSoundElapsedTicks(h), 1);
    assert.equal(mixer.getSoundElapsedTime(h), 16);
    mixer.pauseHandle(h, true);
    mixer.skipTick();
    mixer.renderTick(out, 100);
    assert.equal(peakOf(out), 0);
    assert.equal(mixer.getSoundElapsedTicks(h), 1);
    mixer.pauseHandle(h, false);
    mixer.setChannelVolume(h, 51);
    mixer.setVolumeForSoundType(SoundType.SFX, 127);
    mixer.renderTick(out, 100);
    assert.ok(Math.abs(out[1] - (127 / 128) * (51 / 255) * (127 / 255)) < 1e-6);
    for (let t = 0; t < 7; t++) mixer.skipTick();
    assert.equal(mixer.isSoundHandleActive(h), true);
    mixer.skipTick();
    assert.equal(mixer.isSoundHandleActive(h), false, '1000 samples at 6000 Hz are 10 ticks');
    assert.equal(mixer.getSoundElapsedTicks(h), 0);

    const looped = mixer.playStream(SoundType.SFX, stream, { loops: 3 });
    for (let t = 0; t < 25; t++) mixer.skipTick();
    assert.equal(mixer.getCompleteIterations(looped), 2);
    assert.equal(mixer.isSoundHandleActive(looped), true);
    for (let t = 0; t < 5; t++) mixer.skipTick();
    assert.equal(mixer.isSoundHandleActive(looped), false);
    // 16-bit and float streams, and clipping of the sum
    mixer.playStream(SoundType.SFX, { data: Int16Array.from({ length: 200 }, () => 32767), rate: 6000 });
    mixer.playStream(SoundType.Speech, { data: Float32Array.from({ length: 200 }, () => 0.75), rate: 6000 });
    mixer.setVolumeForSoundType(SoundType.SFX, 255);
    mixer.renderTick(out, 100);
    assert.equal(out[50], 1);
    mixer.stopAll();
    assert.equal(mixer.activeChannels, 0);
  });

  test('with and without a device a game hears the same thing happen', () => {
    const run = (output, driver) => {
      const { s } = sci0State({ output, driver });
      const obj = s.newObject(0x1000, { number: 1, loop: 2 });
      doSound(s, D0.Init, obj);
      doSound(s, D0.Play, obj);
      const timeline = [];
      for (let t = 0; t < 345; t++) {
        s.tick();
        timeline.push([s.get(obj, 'state'), s.get(obj, 'signal'), s.get(obj, 'loop'), s.sound.music.getSlot(obj).ticker]);
      }
      return timeline;
    };
    const silent = run(new NullOutput(), 'none');
    let total = 0;
    let peak = 0;
    const rendered = run(new BufferOutput({ sampleRate: 22050, onChunk: (c) => { total += c.length; peak = Math.max(peak, peakOf(c)); } }), 'adlib');
    assert.deepEqual(rendered, silent);
    assert.equal(silent.at(-1)[0], kSoundStopped);
    assert.equal(total, Math.floor(345 * 22050 / 60));
    assert.ok(peak > 0.02 && peak <= 1, `the AdLib music is in the output (peak ${peak})`);
  });

  test('switching the output keeps playing; master volume and mute', () => {
    const { s } = sci1State({ driver: 'adlib' });
    doAudio(s, 2, 1);
    for (let t = 0; t < 10; t++) s.sound.onTick();
    const output = new BufferOutput({ sampleRate: 48000, keep: true });
    s.sound.setOutput(output);
    assert.equal(s.sound.driver.getSampleRate(), 48000);
    for (let t = 0; t < 10; t++) s.sound.onTick();
    assert.equal(doAudio(s, 6), 20);
    const heard = output.take();
    assert.equal(heard.length, 8000);
    assert.ok(peakOf(heard) > 0.01);
    output.setMasterVolume(0.5);
    for (let t = 0; t < 10; t++) s.sound.onTick();
    const half = peakOf(output.take());
    output.setMuted(true);
    assert.equal(output.isMuted(), true);
    for (let t = 0; t < 10; t++) s.sound.onTick();
    assert.equal(peakOf(output.take()), 0);
    assert.ok(half > 0);
    s.sound.setOutput(null);
    s.sound.onTick();
    assert.equal(doAudio(s, 6), 41);
    s.sound.dispose();
    s.sound.onTick();
    assert.equal(s.sound.mixer.activeChannels, 0);
  });

  /** The few parts of a Web Audio context that AudioOutput uses, recording what gets scheduled. */
  class FakeAudioContext {
    constructor(sampleRate = 44100) {
      this.sampleRate = sampleRate;
      this.currentTime = 0;
      this.state = 'running';
      this.destination = { name: 'destination' };
      this.started = [];
      this.gain = { value: 1 };
    }

    createGain() {
      const ctx = this;
      return { gain: ctx.gain, connect(node) { ctx.connected = node; }, disconnect() { ctx.connected = null; } };
    }

    createBuffer(channels, length, rate) {
      return { length, rate, data: new Float32Array(length), copyToChannel(src) { this.data.set(src); } };
    }

    createBufferSource() {
      const ctx = this;
      return {
        buffer: null,
        connect() {},
        start(when) {
          this.entry = { when, data: this.buffer.data, stopped: false };
          ctx.started.push(this.entry);
        },
        stop() { this.entry.stopped = true; },
      };
    }

    resume() {
      this.state = 'running';
      return Promise.resolve();
    }
  }

  test('AudioOutput without AudioWorklet: buffers back to back at a fixed latency, resync after a stall', async () => {
    const ctx = new FakeAudioContext(44100);
    const output = new AudioOutput(ctx, { latency: 0.05 });
    await output.ready;
    assert.equal(output.mode, 'fallback');
    assert.equal(output.sampleRate, 44100);
    assert.equal(ctx.connected, ctx.destination);
    const mixer = new SoundMixer();
    mixer.playStream(SoundType.SFX, { data: Float32Array.from({ length: 44100 }, (_, i) => Math.sin(i / 20)), rate: 44100 });

    ctx.currentTime = 1;
    for (let t = 0; t < 6; t++) {
      output.tick(mixer);
      ctx.currentTime += 1 / 60;
    }
    assert.equal(ctx.started.length, 6);
    assert.ok(Math.abs(ctx.started[0].when - 1.05) < 1e-9, 'the first buffer starts one latency ahead');
    for (let i = 1; i < 6; i++) {
      assert.ok(Math.abs(ctx.started[i].when - (1.05 + i * 735 / 44100)) < 1e-9, 'each buffer starts where the last one ends');
    }
    // the sample runs through the buffers without a seam: buffer 1 starts with sample 735 of the stream
    assert.ok(Math.abs(ctx.started[1].data[0] - Math.sin(735 / 20)) < 1e-6);
    assert.ok(Math.abs(ctx.started[0].data[0]) < 1e-6, 'the very first buffer fades in');
    assert.ok(Math.abs(ctx.started[0].data[700] - Math.sin(700 / 20)) < 1e-6);

    // a stall longer than the latency: start over one latency ahead instead of scheduling in the past
    ctx.currentTime = 5;
    output.tick(mixer);
    assert.ok(Math.abs(ctx.started[6].when - 5.05) < 1e-9);
    // the engine catching up in a burst does not pile up delay: what is queued too far ahead is taken back
    for (let t = 0; t < 60; t++) output.tick(mixer);
    const queued = ctx.started.filter((b) => !b.stopped);
    const ahead = Math.max(...queued.map((b) => b.when + b.data.length / 44100)) - ctx.currentTime;
    assert.ok(ahead <= 0.05 + 0.15 + 1e-9, `never more than the maximum latency ahead (${ahead})`);
    assert.ok(ctx.started.some((b) => b.stopped));
    assert.equal(mixer.ticks, 67, 'the engine side advanced every tick all the same');
    // back in step with the clock, the queue settles at the latency again
    for (let t = 0; t < 30; t++) {
      ctx.currentTime += 1 / 60;
      output.tick(mixer);
    }
    const settled = ctx.started.filter((b) => !b.stopped).at(-1);
    assert.ok(settled.when - ctx.currentTime < 0.05 + 0.15);

    // a suspended context: nothing is scheduled, and playing resumes cleanly
    ctx.state = 'suspended';
    const before = ctx.started.length;
    for (let t = 0; t < 10; t++) output.tick(mixer);
    assert.equal(ctx.started.length, before);
    await output.resume();
    ctx.currentTime = 9;
    output.tick(mixer);
    assert.ok(Math.abs(ctx.started.at(-1).when - 9.05) < 1e-9);

    output.setMasterVolume(0.25);
    assert.equal(ctx.gain.value, 0.25);
    output.setMuted(true);
    assert.equal(ctx.gain.value, 0);
    output.setMuted(false);
    assert.equal(ctx.gain.value, 0.25);
    output.dispose();
    assert.equal(ctx.connected, null);
    assert.throws(() => new AudioOutput(null), /AudioContext/);
  });

  test('AudioOutput with AudioWorklet posts each tick to the processor', async () => {
    const ctx = new FakeAudioContext(48000);
    const posted = [];
    let moduleUrl = null;
    ctx.audioWorklet = { addModule: (url) => { moduleUrl = url; return Promise.resolve(); } };
    const saved = { node: globalThis.AudioWorkletNode };
    globalThis.AudioWorkletNode = class {
      constructor(context, name, options) {
        this.name = name;
        this.options = options;
        this.port = { postMessage: (message) => posted.push(message), onmessage: null };
        ctx.node = this;
      }

      connect() {}
      disconnect() {}
    };
    try {
      const output = new AudioOutput(ctx, { latency: 0.1 });
      const mixer = new SoundMixer();
      output.tick(mixer); // before the processor is there: dropped
      assert.equal(output.mode, 'pending');
      await output.ready;
      assert.equal(output.mode, 'worklet');
      assert.match(String(moduleUrl), /^blob:/);
      assert.equal(ctx.node.name, 'sci-engine-output');
      assert.deepEqual(ctx.node.options.processorOptions, { targetSamples: 4800, maxSamples: 12000 });
      for (let t = 0; t < 3; t++) output.tick(mixer);
      assert.deepEqual(posted.map((m) => m.type), ['reset', 'chunk', 'chunk', 'chunk']);
      assert.equal(posted[1].samples.length, 800);
      ctx.node.port.onmessage({ data: { type: 'stats', fill: 4000, underruns: 1, resyncs: 0 } });
      assert.deepEqual(output.stats, { fill: 4000, underruns: 1, resyncs: 0 });
      output.dispose();
    } finally {
      globalThis.AudioWorkletNode = saved.node;
    }
  });

  test('the worklet processor: fixed latency, no clicks at chunk borders, recovery after a stall', () => {
    // Run the processor's source outside a browser
    let Processor = null;
    const make = new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', AUDIO_WORKLET_SOURCE);
    make(class { constructor() { this.port = { postMessage() {}, onmessage: null }; } }, (name, cls) => { Processor = cls; }, 48000);
    const proc = new Processor({ processorOptions: { targetSamples: 2400, maxSamples: 9600 } });
    let phase = 0;
    const chunk = (n = 800) => {
      const c = new Float32Array(n);
      for (let i = 0; i < n; i++) c[i] = 0.5 * Math.sin((phase++) * 2 * Math.PI * 200 / 48000);
      return c;
    };
    const post = (samples) => proc.port.onmessage({ data: { type: 'chunk', samples } });
    const outputs = [];
    const run = (blocks) => {
      for (let b = 0; b < blocks; b++) {
        const out = [new Float32Array(128), new Float32Array(128)];
        proc.process([], [out]);
        assert.deepEqual(out[1], out[0]);
        outputs.push(...out[0]);
      }
    };
    const maxStep = (from = 0) => {
      let m = 0;
      for (let i = Math.max(1, from); i < outputs.length; i++) m = Math.max(m, Math.abs(outputs[i] - outputs[i - 1]));
      return m;
    };
    // a 200 Hz sine of amplitude 0.5 moves at most 0.0131 per sample; allow for the bridging offset
    const limit = 0.5 * 2 * Math.PI * 200 / 48000 * 1.6;

    // nothing plays until the latency is filled
    post(chunk());
    post(chunk());
    run(4);
    assert.equal(peakOf(outputs), 0);
    post(chunk());
    // steady state: one 800 sample chunk per 6.25 blocks of 128
    let owed = 0;
    for (let i = 0; i < 400; i++) {
      run(1);
      owed += 128;
      while (owed >= 800) { post(chunk()); owed -= 800; }
    }
    assert.ok(peakOf(outputs.slice(-4800)) > 0.45, 'playing');
    assert.ok(maxStep() <= limit, `no clicks at chunk borders (largest step ${maxStep()})`);
    assert.equal(proc.underruns, 0);
    assert.equal(proc.resyncs, 0);
    const fill = proc.w - proc.r;
    assert.ok(fill > 1200 && fill < 4000, `the latency holds (${fill} samples buffered)`);

    // a stall: the buffer runs dry, the output fades to silence without a click
    const mark = outputs.length;
    run(60);
    assert.equal(proc.underruns, 1);
    assert.equal(peakOf(outputs.slice(-128 * 10)), 0);
    assert.ok(maxStep(mark) <= limit, `no click when the sound stops (${maxStep(mark)})`);
    // then the engine catches up with a burst: more than the maximum, so the processor skips ahead
    for (let i = 0; i < 20; i++) post(chunk());
    const mark2 = outputs.length;
    run(1);
    assert.equal(proc.resyncs, 1);
    assert.ok(proc.w - proc.r <= 2400, `back at the latency at once (${proc.w - proc.r})`);
    for (let i = 0; i < 200; i++) {
      run(1);
      owed += 128;
      while (owed >= 800) { post(chunk()); owed -= 800; }
    }
    assert.ok(peakOf(outputs.slice(-4800)) > 0.45, 'playing again');
    assert.ok(maxStep(mark2) <= limit, `no click when it starts again (${maxStep(mark2)})`);
    const fill2 = proc.w - proc.r;
    assert.ok(fill2 > 1200 && fill2 < 4000, `back at the latency (${fill2})`);

    // a smaller burst leaves more than the latency in the buffer: after a moment the processor skips that too
    for (let i = 0; i < 7; i++) post(chunk());
    assert.ok(proc.w - proc.r > 2400 + 4000);
    const mark3 = outputs.length;
    for (let i = 0; i < 1500; i++) {
      run(1);
      owed += 128;
      while (owed >= 800) { post(chunk()); owed -= 800; }
    }
    assert.equal(proc.resyncs, 2);
    assert.ok(proc.w - proc.r < 4000, `the delay does not stay (${proc.w - proc.r})`);
    assert.ok(maxStep(mark3) <= limit, `no click when it skips (${maxStep(mark3)})`);

    // a clock that runs a little fast is followed by reading a little faster, not by dropping
    const resyncs = proc.resyncs;
    for (let i = 0; i < 3000; i++) {
      run(1);
      owed += 128 * 1.002;
      while (owed >= 800) { post(chunk()); owed -= 800; }
    }
    assert.equal(proc.resyncs, resyncs);
    assert.equal(proc.underruns, 1);
    assert.ok(proc.w - proc.r < 9600);
  });
});

// ---- real games (opt-in) -------------------------------------------------------------------------

describe('real games', () => {
  const folders = listExtraGameFolders();
  const skip = folders.length === 0 ? 'set SCI_TEST_GAMES to a folder of game folders' : false;

  /** The DoSound generation of a game, from its resources alone (the engine detects it from the scripts). */
  function soundVersions(game) {
    if (game.version.SoundFormat === SoundFormat.SCI1) {
      const late = game.version.MapFormat >= ResourceMapFormat.SCI1;
      let sciVersion = SciVersion.V1_EGA_ONLY;
      if (game.version.MapFormat >= ResourceMapFormat.SCI11) sciVersion = SciVersion.V1_1;
      else if (late) sciVersion = SciVersion.V1_LATE;
      return { sciVersion, soundType: late ? SciVersion.V1_LATE : SciVersion.V1_EARLY };
    }
    // ResourceManager::detectEarlySound
    const res = game.get(ResourceType.Sound, 1)?.data;
    const lateSound = res && res.length >= 0x22 && (res[0x1f] | (res[0x20] << 8)) === 0 && res[0x21] === 0;
    return { sciVersion: SciVersion.V0_LATE, soundType: lateSound ? SciVersion.V0_LATE : SciVersion.V0_EARLY };
  }

  for (const folder of folders) {
    const name = folder.split(/[\\/]/).pop();
    test(`${name}: every sound parses, the first ones play to their end on the AdLib driver`, { skip }, () => {
      const game = new Game(readFolder(folder));
      const versions = soundVersions(game);
      const D = versions.soundType <= SciVersion.V0_LATE ? D0 : (versions.soundType === SciVersion.V1_EARLY ? D1E : D1);
      const numbers = game.list(ResourceType.Sound).map((b) => b.number);
      const playable = [];
      for (const device of ['adlib', 'pcjr', 'pcspeaker']) {
        const s = makeState(game, versions);
        const driver = new MidiPlayer_Null(versions.soundType, { emulate: device });
        s.sound = createSound(s, { driver });
        let obj = 0x1000;
        for (const number of numbers) {
          const res = new SoundResource(number, s.resMan, versions.soundType);
          if (!res.exists()) continue;
          for (const track of res.tracks) assert.equal(track.channelCount, track.channels.length, `sound ${number}`);
          // loading it builds the stream the parser plays
          s.newObject(obj, { number, loop: 1, vol: 127 });
          doSound(s, D.Init, obj);
          const entry = s.sound.music.getSlot(obj);
          if (entry.pMidiParser) {
            const mixed = entry.pMidiParser.getMixedData();
            assert.deepEqual([...mixed.subarray(mixed.length - 4)], [0xff, 0x2f, 0, 0], `sound ${number}`);
            if (device === 'adlib' && mixed.length > 60) playable.push(number);
          }
          doSound(s, D.Dispose, obj);
          obj += 2;
        }
        assert.equal(s.sound.music.getPlayList().length, 0);
      }
      assert.ok(numbers.length > 0);

      // play a few with the AdLib driver, rendering audio
      let peak = 0;
      let samples = 0;
      const output = new BufferOutput({
        sampleRate: 22050,
        onChunk: (c) => {
          samples += c.length;
          for (let i = 0; i < c.length; i++) {
            const v = c[i];
            if (!(v >= -1 && v <= 1)) assert.fail(`a sample out of range: ${v}`);
            if (v > peak) peak = v;
            else if (-v > peak) peak = -v;
          }
        },
      });
      const s = makeState(game, versions);
      s.sound = createSound(s, { driver: 'adlib', output });
      assert.equal(s.sound.musicType, 'adlib', s.warnings.join('; '));
      const sci0 = versions.soundType <= SciVersion.V0_LATE;
      let obj = 0x1000;
      for (const number of playable.slice(0, 4)) {
        s.newObject(obj, { number, loop: 1, vol: 127, priority: 1 });
        doSound(s, D.Init, obj);
        if (sci0) doSound(s, D.Play, obj);
        else doSound(s, D.Play, obj, 0);
        let ticks = 0;
        const playing = () => (sci0 ? s.get(obj, 'state') === kSoundPlaying : s.get(obj, 'handle') !== 0);
        while (playing() && ticks < 60 * 60 * 4) {
          s.sound.onTick();
          if (sci0) s.sound.updateSci0Cues();
          else doSound(s, D.UpdateCues, obj);
          ticks++;
        }
        assert.ok(!playing(), `sound ${number} ends (${ticks} ticks)`);
        assert.equal(s.get(obj, 'signal'), SIGNAL_OFFSET, `sound ${number}`);
        doSound(s, D.Dispose, obj);
        obj += 2;
      }
      assert.ok(samples > 0);
      assert.ok(peak > 0.01, `something was heard (peak ${peak})`);
    });
  }

  if (folders.length === 0) test('real games', { skip }, () => {});
});
