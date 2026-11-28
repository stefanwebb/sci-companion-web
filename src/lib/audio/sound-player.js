// In-browser playback of Sound models (the role MidiPlayer.cpp / AudioPlayback.cpp play in
// SCICompanion). Events are scheduled a fraction of a second ahead against the AudioContext clock,
// so timing is sample accurate with the built-in synth and timestamped for Web MIDI outputs.
//
// The sequencing logic (which events a device plays, tick <-> time conversion, the look-ahead window,
// looping, state chasing after a seek) lives in pure functions at the top of this file and is unit
// tested under Node. SoundPlayer itself only needs an object with a `currentTime` property and an
// output with send(), so it can also be driven by a fake clock in tests.

import {
  Command, Controller, CONTROL_CHANNEL, LOOP_PROGRAM, DeviceType, SoundFormat,
  getDeviceChannelIds, getTrack, ticksPerSecond, eventStatus,
} from '../resources/sound.js';
import { getDigitalSample } from '../resources/sound-ops.js';
import { Synth, MT32_TO_GM, createMidiOutputAdapter } from './synth.js';

// ---- pure sequencing helpers -----------------------------------------------------------------

/** The device a sound is auditioned with by default: General MIDI, then MT-32, then AdLib, then whatever it has. */
export function defaultPlaybackDevice(sound) {
  const preferred = sound.format === SoundFormat.SCI1
    ? [DeviceType.SCI1_GM, DeviceType.SCI1_RolandGM, DeviceType.SCI1_Adlib]
    : (sound.sci0Early ? [0x01] : [DeviceType.NewGM, DeviceType.RolandMT32, DeviceType.Adlib]);
  for (const type of preferred) {
    const track = getTrack(sound, type);
    if (track && (track.channelIds.length || track.hasDigital)) return type;
  }
  const any = sound.tracks.find((t) => t.type !== 0xf0 && (t.channelIds.length || t.hasDigital));
  return any ? any.type : (preferred[0] ?? null);
}

/** How the built-in synth should interpret a device's program numbers. */
export function synthSettingsForDevice(sound, device) {
  const sci1 = sound.format === SoundFormat.SCI1;
  const mt32 = sci1 ? device === DeviceType.SCI1_RolandGM : (!sound.sci0Early && device === DeviceType.RolandMT32);
  const beeper = sci1
    ? device === DeviceType.SCI1_PCSpeaker || device === DeviceType.SCI1_Tandy
    : (sound.sci0Early ? device === 0x02 || device === 0x04 : device === DeviceType.PCSpeaker || device === DeviceType.Tandy1000);
  return {
    programMap: mt32 ? MT32_TO_GM : null,
    timbre: beeper ? 'square' : 'gm',
    percussionChannel: beeper ? null : 9,
  };
}

/**
 * Flattens the channels a device plays into one time-ordered playback list.
 *
 * @param {object} sound Sound model
 * @param {{ device?: number, channelIds?: number[] }} [options] device to play (default
 *   defaultPlaybackDevice) or an explicit channel list
 * @returns {{
 *   events: Array<object>, endTick: number, loopTick: number, hasLoopPoint: boolean, ticksPerSecond: number,
 *   device: number|null, channels: Array<{ id: number, number: number }>, cues: Array<object>, hasDigital: boolean
 * }}
 *   events are { tick, kind: 'midi', status, data1, data2, channelId }
 *            | { tick, kind: 'cue', value, cumulative, channelId }
 *            | { tick, kind: 'loop', channelId }
 *   Control channel traffic (reverb, hold, ...) and system exclusive data are left out.
 */
export function buildSequence(sound, options = {}) {
  const device = options.channelIds ? (options.device ?? null) : (options.device ?? defaultPlaybackDevice(sound));
  const ids = options.channelIds ?? (device === null ? [] : getDeviceChannelIds(sound, device));
  const channels = ids.map((id) => sound.channels[id]).filter(Boolean);

  const lists = channels.map((c) => c.events);
  const pos = lists.map(() => 0);
  const events = [];
  let loopTick = null;
  for (;;) {
    let best = -1;
    for (let i = 0; i < lists.length; i++) {
      const e = lists[i][pos[i]];
      if (!e) continue;
      const b = best < 0 ? null : lists[best][pos[best]];
      if (!b || e.tick < b.tick || (e.tick === b.tick && (e.order ?? Infinity) < (b.order ?? Infinity))) best = i;
    }
    if (best < 0) break;
    const e = lists[best][pos[best]++];
    const channelId = channels[best].id;
    if (e.command === Command.SysEx) continue;
    if (e.command === Command.Control && e.data1 === Controller.Cue) {
      events.push({ tick: e.tick, kind: 'cue', value: e.data2, cumulative: true, channelId });
    } else if (e.channel === CONTROL_CHANNEL) {
      if (e.command === Command.ProgramChange) {
        if (e.data1 === LOOP_PROGRAM) {
          loopTick = e.tick;
          events.push({ tick: e.tick, kind: 'loop', channelId });
        } else {
          events.push({ tick: e.tick, kind: 'cue', value: e.data1, cumulative: false, channelId });
        }
      }
      // Everything else on channel 15 talks to the interpreter, not to a synthesizer.
    } else {
      events.push({ tick: e.tick, kind: 'midi', status: eventStatus(e), data1: e.data1, data2: e.data2, channelId });
    }
  }
  const lastTick = events.length ? events[events.length - 1].tick : 0;
  const track = device === null ? null : getTrack(sound, device);
  return {
    events,
    endTick: Math.max(sound.totalTicks ?? 0, lastTick),
    loopTick: loopTick ?? 0,
    hasLoopPoint: loopTick !== null,
    ticksPerSecond: ticksPerSecond(sound),
    device,
    channels: channels.map((c) => ({ id: c.id, number: c.number })),
    cues: events.filter((e) => e.kind === 'cue'),
    hasDigital: !!(sound.digital && (track ? track.hasDigital : sound.tracks.some((t) => t.hasDigital))),
  };
}

export function ticksToSeconds(ticks, ticksPerSec, speed = 1) {
  return ticks / (ticksPerSec * speed);
}

export function secondsToTicks(seconds, ticksPerSec, speed = 1) {
  return seconds * ticksPerSec * speed;
}

/** Index of the first event at or after `tick` (binary search). */
export function findEventIndex(events, tick) {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].tick < tick) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * The look-ahead step: collects the events between the cursor and `windowTicks` further on,
 * wrapping to the loop tick at the end of the song when looping.
 *
 * @param {object} sequence from buildSequence
 * @param {{ tick: number, index: number }} cursor next unscheduled position (index into sequence.events)
 * @param {number} windowTicks how far to look ahead (may be fractional)
 * @param {{ loop?: boolean }} [options]
 * @returns {{ items: Array<{ event: object, offset: number }>, wraps: Array<{ offset: number, from: number, to: number }>,
 *   cursor: { tick: number, index: number }, elapsed: number, ended: boolean }}
 *   `offset` is in ticks from the cursor's starting position (playing time, so it keeps growing across
 *   loop wraps); `elapsed` is how many ticks of playing time were consumed (less than windowTicks only
 *   when the song ended).
 */
export function collectWindow(sequence, cursor, windowTicks, { loop = false } = {}) {
  const { events, endTick, loopTick } = sequence;
  const items = [];
  const wraps = [];
  let { tick, index } = cursor;
  let elapsed = 0;
  let remaining = Math.max(0, windowTicks);
  let ended = false;
  for (;;) {
    const limit = tick + remaining;
    const reachesEnd = limit >= endTick;
    while (index < events.length && (reachesEnd || events[index].tick < limit)) {
      const event = events[index++];
      items.push({ event, offset: elapsed + Math.max(0, event.tick - tick) });
    }
    if (!reachesEnd) {
      elapsed += remaining;
      tick = limit;
      break;
    }
    const toEnd = Math.max(0, endTick - tick);
    elapsed += toEnd;
    remaining -= toEnd;
    // A loop needs somewhere to go back to; a zero length loop would spin forever.
    if (loop && endTick > loopTick && wraps.length < 1000) {
      wraps.push({ offset: elapsed, from: endTick, to: loopTick });
      tick = loopTick;
      index = findEventIndex(events, loopTick);
      if (remaining <= 0) break;
    } else {
      tick = endTick;
      ended = true;
      break;
    }
  }
  return { items, wraps, cursor: { tick, index }, elapsed, ended };
}

const CHASED_CONTROLLERS = [1, 7, 10, 11, 91, 93];

/**
 * The messages needed to bring a synthesizer to the state the song has at `tick` when starting
 * there: each channel's latest program, selected controllers and pitch bend.
 * @returns {Array<{ status: number, data1: number, data2: number, channelId: number }>}
 */
export function chaseEvents(sequence, tick) {
  const programs = new Map();
  const controllers = new Map();
  const bends = new Map();
  for (const e of sequence.events) {
    if (e.tick >= tick) break;
    if (e.kind !== 'midi') continue;
    const command = e.status & 0xf0;
    const channel = e.status & 0x0f;
    if (command === 0xc0) programs.set(channel, e);
    else if (command === 0xe0) bends.set(channel, e);
    else if (command === 0xb0 && CHASED_CONTROLLERS.includes(e.data1)) controllers.set(channel * 128 + e.data1, e);
  }
  const pick = (e) => ({ status: e.status, data1: e.data1, data2: e.data2, channelId: e.channelId });
  return [...programs.values(), ...controllers.values(), ...bends.values()].map(pick);
}

/** What a Sound object's `signal` (last non-cumulative cue) and `dataInc` (sum of cumulative cues) are at `tick`. */
export function cueStateAt(sequence, tick) {
  let signal = null;
  let dataInc = 0;
  for (const e of sequence.events) {
    if (e.tick > tick) break;
    if (e.kind !== 'cue') continue;
    if (e.cumulative) dataInc += e.value; else signal = e.value;
  }
  return { signal, dataInc };
}

/**
 * Converts decoded audio to float channel data an AudioBuffer accepts. Browsers refuse buffers below
 * 8000 Hz (Sierra used rates down to 4000 Hz), so slow clips are upsampled by an integer factor.
 * @param {{ frequency: number, bitsPerSample: number, stereo?: boolean, samples: Uint8Array|Int16Array }} audio
 * @returns {{ sampleRate: number, channels: Float32Array[], frames: number }}
 */
export function audioToFloatChannels(audio, minSampleRate = 8000) {
  const channelCount = audio.stereo ? 2 : 1;
  const frames = Math.floor(audio.samples.length / channelCount);
  const factor = Math.max(1, Math.ceil(minSampleRate / Math.max(1, audio.frequency)));
  const scale = audio.bitsPerSample === 16 ? (v) => v / 32768 : (v) => (v - 128) / 128;
  const channels = [];
  for (let ch = 0; ch < channelCount; ch++) {
    const out = new Float32Array(frames * factor);
    for (let i = 0; i < frames; i++) {
      const a = scale(audio.samples[i * channelCount + ch]);
      if (factor === 1) { out[i] = a; continue; }
      const b = i + 1 < frames ? scale(audio.samples[(i + 1) * channelCount + ch]) : a;
      for (let k = 0; k < factor; k++) out[i * factor + k] = a + ((b - a) * k) / factor;
    }
    channels.push(out);
  }
  return { sampleRate: Math.max(1, audio.frequency) * factor, channels, frames: frames * factor };
}

// ---- digital audio ---------------------------------------------------------------------------

/**
 * Plays a decoded audio clip (an Audio model from readAudio / decodeWav, or { frequency, samples }).
 * @param {AudioContext} audioContext
 * @param {object} audio
 * @param {{ when?: number, offset?: number, loop?: boolean, playbackRate?: number, volume?: number,
 *   destination?: AudioNode, onended?: () => void }} [options] offset in seconds into the clip
 * @returns {{ stop: () => void, source: AudioBufferSourceNode, buffer: AudioBuffer, duration: number,
 *   startTime: number, ended: Promise<void> }}
 */
export function playAudio(audioContext, audio, options = {}) {
  const model = { bitsPerSample: audio.samples instanceof Int16Array ? 16 : 8, ...audio };
  const data = audioToFloatChannels(model);
  const buffer = audioContext.createBuffer(data.channels.length, Math.max(1, data.frames), data.sampleRate);
  data.channels.forEach((channel, i) => {
    if (channel.length) buffer.getChannelData(i).set(channel);
  });
  const source = audioContext.createBufferSource();
  source.buffer = buffer;
  source.loop = !!options.loop;
  if (options.playbackRate) source.playbackRate.value = options.playbackRate;
  let tail = source;
  if (options.volume !== undefined && audioContext.createGain) {
    const gain = audioContext.createGain();
    gain.gain.value = options.volume;
    source.connect(gain);
    tail = gain;
  }
  tail.connect(options.destination ?? audioContext.destination);
  let stopped = false;
  let resolveEnded;
  const ended = new Promise((resolve) => { resolveEnded = resolve; });
  source.onended = () => {
    try { tail.disconnect(); } catch { /* already disconnected */ }
    resolveEnded();
    if (!stopped && options.onended) options.onended();
  };
  const startTime = options.when ?? audioContext.currentTime;
  const offset = Math.max(0, Math.min(options.offset ?? 0, buffer.duration));
  source.start(startTime, offset);
  return {
    source,
    buffer,
    duration: buffer.duration,
    startTime,
    ended,
    stop() {
      if (stopped) return;
      stopped = true;
      try { source.stop(); } catch { /* never started */ }
    },
  };
}

// ---- player ----------------------------------------------------------------------------------

const emit = (target, type, detail) => target.dispatchEvent(new CustomEvent(type, { detail }));

/**
 * Plays Sound models.
 *
 *   const player = new SoundPlayer(new AudioContext());
 *   player.load(sound, { device, version });
 *   player.addEventListener('cue', (e) => console.log(e.detail));
 *   player.play();
 *
 * Events (CustomEvent, data in `detail`):
 *   'tick'         { tick, seconds }               position updates while playing (every scheduler pass)
 *   'cue'          { tick, value, cumulative }     a cue point was reached
 *   'loop'         { from, to }                    playback wrapped around to the loop point
 *   'ended'        {}                              the end was reached (not fired when looping)
 *   'statechange'  { state }                       'playing' | 'paused' | 'stopped'
 */
export class SoundPlayer extends EventTarget {
  /**
   * @param {AudioContext} audioContext (anything with `currentTime` works when an `output` is supplied)
   * @param {{ lookahead?: number, interval?: number, output?: object, timer?: boolean }} [options]
   *   lookahead  seconds of events scheduled ahead of the clock (default 0.2)
   *   interval   scheduler period in ms (default 25)
   *   output     object with send(status, data1, data2, time), allNotesOff(time, channel?), reset(time)
   *              to use instead of the built-in synth (see setOutput)
   *   timer      false: no interval timer; call update() yourself (tests, offline rendering)
   */
  constructor(audioContext, options = {}) {
    super();
    this.audioContext = audioContext;
    this.lookahead = options.lookahead ?? 0.2;
    this.interval = options.interval ?? 25;
    this._useTimer = options.timer !== false;
    this._output = options.output ?? null;
    this._ownSynth = null;
    this._sound = null;
    this._sequence = null;
    this._settings = null;
    this._loop = false;
    this._speed = 1;
    this._tempo = 120;
    this._muted = new Set();
    this._state = 'stopped';
    this._position = 0; // ticks, while not playing
    this._cursor = { tick: 0, index: 0 };
    this._cursorTime = 0;
    this._anchors = [];
    this._pending = [];
    this._endTime = null;
    this._timerId = null;
    this._lastUpdate = null;
    this._sample = null;
    this._volume = 1;
  }

  // ---- setup ---------------------------------------------------------------------------------

  /**
   * Selects what to play. Stops any current playback.
   * @param {object} sound Sound model
   * @param {{ device?: number, version?: object, channelIds?: number[] }} [options]
   *   device      device (track) to play; default: defaultPlaybackDevice(sound)
   *   channelIds  play exactly these channels instead of a device's
   *   version     accepted for symmetry with the codecs (the sound knows its own format)
   */
  load(sound, options = {}) {
    this.stop();
    this._sound = sound;
    this._sequence = buildSequence(sound, options);
    this._tempo = sound.tempo;
    this._muted = new Set([...this._muted].filter((id) => this._sequence.channels.some((c) => c.id === id)));
    this._settings = synthSettingsForDevice(sound, this._sequence.device);
    if (this._output && this._output.configure) this._output.configure(this._settings);
    this._position = 0;
    return this;
  }

  /** The device being played (null with an explicit channel list). */
  get device() { return this._sequence ? this._sequence.device : null; }
  get sound() { return this._sound; }
  /** The prepared playback list (see buildSequence). */
  get sequence() { return this._sequence; }
  /** [{ id, number, muted }] for the channels in the current selection. */
  get channels() {
    return this._sequence ? this._sequence.channels.map((c) => ({ ...c, muted: this._muted.has(c.id) })) : [];
  }

  /**
   * Routes playback to a Web MIDI output (a MIDIOutput), to any object with the synth interface, or
   * back to the built-in synth (null).
   */
  setOutput(output) {
    const wasPlaying = this._state === 'playing';
    if (wasPlaying) this.pause();
    if (output && typeof output.send === 'function' && typeof output.allNotesOff !== 'function') {
      this._output = createMidiOutputAdapter(output, this.audioContext);
    } else {
      this._output = output ?? null;
    }
    if (this._output && this._settings && this._output.configure) this._output.configure(this._settings);
    if (wasPlaying) this.play();
  }

  /** The object events are sent to (the built-in Synth is created on first use). */
  get output() {
    if (this._output) return this._output;
    if (!this._ownSynth) {
      this._ownSynth = new Synth(this.audioContext, this._settings ?? {});
      this._ownSynth.volume = this._volume;
    } else if (this._settings) {
      this._ownSynth.configure(this._settings);
    }
    return this._ownSynth;
  }

  /** Volume of the built-in synth and digital sample, 0..1. */
  get volume() { return this._volume; }
  set volume(v) {
    this._volume = Math.max(0, Math.min(1, v));
    if (this._ownSynth) this._ownSynth.volume = this._volume;
  }

  // ---- transport -----------------------------------------------------------------------------

  get state() { return this._state; }
  get playing() { return this._state === 'playing'; }
  get paused() { return this._state === 'paused'; }

  /** Length in ticks. */
  get duration() { return this._sequence ? this._sequence.endTick : 0; }
  /** Length in seconds at the current tempo and speed. */
  get durationSeconds() { return this._sequence ? this.duration / this._rate() : 0; }

  /** Current position in ticks (what is audible now, not what has been scheduled). */
  get position() {
    if (this._state !== 'playing') return this._position;
    const now = this.audioContext.currentTime;
    let anchor = this._anchors[0];
    for (const a of this._anchors) {
      if (a.time <= now) anchor = a; else break;
    }
    if (!anchor) return this._position;
    const tick = anchor.tick + Math.max(0, now - anchor.time) * this._rate();
    return Math.max(0, Math.min(this.duration, tick));
  }
  get positionSeconds() { return this.position / this._rate(); }

  /** Whether playback wraps to the loop point (or the start, if the sound has none) at the end. */
  get loop() { return this._loop; }
  set loop(value) { this._loop = !!value; }

  /** Playback speed multiplier (1 = as written). */
  get speed() { return this._speed; }
  set speed(value) {
    const v = Math.max(0.05, Math.min(8, Number(value) || 1));
    this._retime(() => { this._speed = v; });
  }

  /**
   * Tempo in beats per minute. For resources this is 120 (= 60 ticks per second); a MIDI import
   * plays at its own tempo. Setting it only affects playback: use setTempo() from sound-ops.js to
   * change the sound itself.
   */
  get tempo() { return this._tempo; }
  set tempo(value) {
    const v = Math.max(1, Number(value) || 120);
    this._retime(() => { this._tempo = v; });
  }

  setChannelMuted(channelId, muted) {
    if (muted) this._muted.add(channelId); else this._muted.delete(channelId);
    if (muted && this._state === 'playing' && this._sequence) {
      const channel = this._sequence.channels.find((c) => c.id === channelId);
      if (channel) this.output.allNotesOff(this.audioContext.currentTime, channel.number);
    }
  }
  isChannelMuted(channelId) { return this._muted.has(channelId); }

  play() {
    if (!this._sequence || this._state === 'playing') return;
    if (this.audioContext.state === 'suspended' && this.audioContext.resume) this.audioContext.resume();
    if (this._position >= this.duration) this._position = 0;
    const start = this.audioContext.currentTime + 0.03;
    const output = this.output;
    output.reset(this.audioContext.currentTime);
    for (const e of chaseEvents(this._sequence, this._position)) output.send(e.status, e.data1, e.data2, start);
    this._cursor = { tick: this._position, index: findEventIndex(this._sequence.events, this._position) };
    this._cursorTime = start;
    this._anchors = [{ time: start, tick: this._position }];
    this._pending = [];
    this._endTime = null;
    this._startSample(start);
    this._setState('playing');
    this.update();
    if (this._useTimer && this._timerId === null) {
      this._timerId = setInterval(() => this.update(), this.interval);
    }
  }

  pause() {
    if (this._state !== 'playing') return;
    this._position = this.position;
    this._halt();
    this._setState('paused');
  }

  /** Stops and returns to the beginning. */
  stop() {
    const was = this._state;
    if (was === 'playing') this._halt();
    this._position = 0;
    if (was !== 'stopped') this._setState('stopped');
  }

  /** Jumps to a tick position (keeps playing if it was). */
  seek(tick) {
    const target = Math.max(0, Math.min(this.duration, Number(tick) || 0));
    const wasPlaying = this._state === 'playing';
    if (wasPlaying) this._halt();
    this._position = target;
    if (wasPlaying) {
      this._state = 'paused';
      this.play();
    } else {
      emit(this, 'tick', { tick: target, seconds: target / this._rate() });
    }
  }

  /**
   * One scheduler pass: hands the events of the next look-ahead window to the output and fires due
   * notifications. Runs on a timer while playing; call it yourself when constructed with timer: false.
   */
  update() {
    if (this._state !== 'playing' || !this._sequence) return;
    const now = this.audioContext.currentTime;
    const rate = this._rate();

    // If the timer stalled (background tab), carry on from now instead of bursting through the backlog.
    if (this._cursorTime < now) {
      const lag = now - this._cursorTime;
      this._cursorTime = now;
      for (const a of this._anchors) a.time += lag;
      for (const p of this._pending) p.time += lag;
      if (this._endTime !== null) this._endTime += lag;
    }
    // Look further ahead when passes come slowly.
    const sinceLast = this._lastUpdate === null ? 0 : now - this._lastUpdate;
    this._lastUpdate = now;
    const horizon = now + Math.max(this.lookahead, sinceLast * 2);

    if (this._endTime === null && this._cursorTime < horizon) {
      const windowTicks = (horizon - this._cursorTime) * rate;
      const result = collectWindow(this._sequence, this._cursor, windowTicks, { loop: this._loop });
      const output = this.output;
      for (const { event, offset } of result.items) {
        const time = this._cursorTime + offset / rate;
        if (event.kind === 'midi') {
          const isNoteOn = (event.status & 0xf0) === 0x90 && event.data2 > 0;
          if (isNoteOn && this._muted.has(event.channelId)) continue;
          output.send(event.status, event.data1, event.data2, time);
        } else if (event.kind === 'cue') {
          this._pending.push({ time, type: 'cue', detail: { tick: event.tick, value: event.value, cumulative: event.cumulative } });
        }
      }
      for (const wrap of result.wraps) {
        const time = this._cursorTime + wrap.offset / rate;
        // Hanging notes would otherwise sound across the jump.
        output.allNotesOff(time);
        for (const e of chaseEvents(this._sequence, wrap.to)) output.send(e.status, e.data1, e.data2, time);
        this._anchors.push({ time, tick: wrap.to });
        this._pending.push({ time, type: 'loop', detail: { from: wrap.from, to: wrap.to } });
      }
      this._cursorTime += result.elapsed / rate;
      this._cursor = result.cursor;
      if (result.ended) this._endTime = this._cursorTime;
    }

    // Notifications whose moment has come.
    this._pending.sort((a, b) => a.time - b.time);
    while (this._pending.length && this._pending[0].time <= now) {
      const p = this._pending.shift();
      emit(this, p.type, p.detail);
    }
    while (this._anchors.length > 1 && this._anchors[1].time <= now) this._anchors.shift();

    if (this._endTime !== null && now >= this._endTime) {
      this._halt();
      this._position = 0;
      emit(this, 'tick', { tick: this.duration, seconds: this.durationSeconds });
      this._setState('stopped');
      emit(this, 'ended', {});
      return;
    }
    const tick = this.position;
    emit(this, 'tick', { tick, seconds: tick / rate });
  }

  /** Stops playback and releases the built-in synth. */
  dispose() {
    this.stop();
    if (this._ownSynth) {
      this._ownSynth.dispose();
      this._ownSynth = null;
    }
    this._sequence = null;
    this._sound = null;
  }

  // ---- internals -----------------------------------------------------------------------------

  /** Ticks per second of playing time. */
  _rate() {
    const division = this._sound ? this._sound.division : 30;
    return Math.max(0.001, (this._tempo * division) / 60) * this._speed;
  }

  _retime(change) {
    if (this._state !== 'playing') {
      change();
      return;
    }
    // Keep the audible position, re-time everything not yet scheduled.
    const now = this.audioContext.currentTime;
    const tick = this.position;
    change();
    const rate = this._rate();
    this._cursorTime = now + Math.max(0, this._cursor.tick - tick) / rate;
    this._anchors = [{ time: now, tick }];
    if (this._endTime !== null) this._endTime = this._cursorTime;
  }

  _halt() {
    if (this._timerId !== null) {
      clearInterval(this._timerId);
      this._timerId = null;
    }
    this._lastUpdate = null;
    this._pending = [];
    this._anchors = [];
    this._endTime = null;
    if (this._output || this._ownSynth) this.output.allNotesOff();
    if (this._sample) {
      this._sample.stop();
      this._sample = null;
    }
  }

  _startSample(when) {
    if (!this._sequence.hasDigital || !this._sound || typeof this.audioContext.createBuffer !== 'function') return;
    const sample = getDigitalSample(this._sound);
    if (!sample) return;
    const offset = this._position / ((this._tempo * this._sound.division) / 60);
    if (offset >= sample.samples.length / Math.max(1, sample.frequency)) return;
    this._sample = playAudio(this.audioContext, { frequency: sample.frequency, bitsPerSample: 8, samples: sample.samples }, { when, offset, volume: this._volume });
  }

  _setState(state) {
    if (this._state === state) return;
    this._state = state;
    emit(this, 'statechange', { state });
  }
}
