// SCI sound resources (MIDI-like music / sound effects), SCI0 and SCI1 formats.
// Ported from SCICompanion (Resources/Sound.cpp) with extra bookkeeping so unmodified resources
// re-serialise byte for byte (the original editor normalises a few things on save).
//
// Model (plain data, structured-clone friendly):
//
//   Sound {
//     format        SoundFormat.SCI0 | SoundFormat.SCI1  - the on-disk layout the model was read from / is written to
//     sci0Early     true for the very early SCI0 layout (1 header byte per channel instead of 2)
//     priority      SCI1 only: sound priority from the 0xF0 header "track", or null when absent
//     tracks        [{ type, channelIds: number[], hasDigital }]   one per playback device (see DeviceType)
//     channels      [{ id, number, flags, poly, priority, voices, events: SoundEvent[], endTick }]
//     digital       null | { frequency, data: Uint8Array /* 8-bit unsigned PCM */, ... }
//     cues          [{ tick, value, cumulative }]   derived from the events (see refreshDerived)
//     loopPoint     tick | null                     derived from the events
//     totalTicks    length in ticks                 derived from the events / end markers
//     tempo, division   120 / 30 for native resources (=> 60 ticks per second); MIDI imports keep the
//                   file's values until they are written (see normalizeTempo)
//     canSetTempo   true for MIDI imports that have not been normalised yet
//   }
//
//   SoundEvent { tick, command, channel, data1, data2 }   absolute tick; command = status & 0xF0
//     + sysex: Uint8Array        for command 0xF0 (bytes after the 0xF0 status, including the final 0xF7)
//     + order / explicitStatus / deltaBytes   serialisation hints, only present on events read from disk
//
// channel.id is always the channel's index in sound.channels; tracks refer to channels by id.
// Several channels may carry the same MIDI channel `number` in SCI1 (one variant per device).

import { ByteReader, ByteWriter } from '../core/stream.js';
import { SoundFormat } from '../core/version.js';

export { SoundFormat };

/** Device ids. SCI0 values are bit flags (one track per bit); SCI1 values are track type ids. */
export const DeviceType = Object.freeze({
  RolandMT32: 0x01,
  YamahaFB01: 0x02,
  Adlib: 0x04,
  Casio: 0x08,
  Tandy1000: 0x10,
  PCSpeaker: 0x20,
  AmigaMac: 0x40,
  NewGM: 0x80,

  SCI1_Adlib: 0x00,
  SCI1_AmigaMac: 0x06,
  SCI1_GM: 0x07,
  SCI1_Unknown08: 0x08,
  SCI1_GameBlaster: 0x09,
  SCI1_Unknown0b: 0x0b,
  SCI1_RolandGM: 0x0c,
  SCI1_PCSpeaker: 0x12,
  SCI1_Tandy: 0x13,

  Digital: 0xff,
});

export const sci0Devices = Object.freeze([
  { type: 0x01, name: 'Roland MT-32 ($01)' },
  { type: 0x02, name: 'Yamaha FB-01 ($02)' },
  { type: 0x04, name: 'AdLib ($04)' },
  { type: 0x08, name: 'Casio ($08)' },
  { type: 0x10, name: 'Tandy 1000 ($10)' },
  { type: 0x20, name: 'PC Speaker ($20)' },
  { type: 0x40, name: 'Amiga/Mac ($40)' },
  { type: 0x80, name: 'General MIDI ($80)' },
]);

/** Early SCI0 (1 header byte per channel) only knows three play flags. */
export const sci0EarlyDevices = Object.freeze([
  { type: 0x01, name: 'AdLib / MT-32 ($01)' },
  { type: 0x02, name: 'Tandy / PCjr ($02)' },
  { type: 0x04, name: 'PC Speaker ($04)' },
]);

export const sci1Devices = Object.freeze([
  { type: 0x00, name: 'AdLib, Sound Blaster ($00)' },
  { type: 0x07, name: 'General MIDI ($07)' },
  { type: 0x09, name: 'Game Blaster ($09)' },
  { type: 0x0c, name: 'Roland MT-32, GM ($0c)' },
  { type: 0x12, name: 'PC Speaker ($12)' },
  { type: 0x13, name: 'Tandy 3v / IBM PS1 ($13)' },
  { type: 0x06, name: 'Amiga/Mac ($06)' },
  { type: 0x08, name: 'Unknown ($08)' },
  { type: 0x0b, name: 'Unknown ($0b)' },
]);

/** The devices a sound of the given format (or the given Sound model) can address. */
export function getDevices(soundOrFormat) {
  if (typeof soundOrFormat === 'object' && soundOrFormat !== null) {
    if (soundOrFormat.format === SoundFormat.SCI1) return sci1Devices;
    return soundOrFormat.sci0Early ? sci0EarlyDevices : sci0Devices;
  }
  return soundOrFormat === SoundFormat.SCI1 ? sci1Devices : sci0Devices;
}

export function getDeviceName(type, soundOrFormat = SoundFormat.SCI0) {
  if (type === DeviceType.Digital) return 'Digital';
  const found = getDevices(soundOrFormat).find((d) => d.type === type);
  return found ? found.name : `Unknown ($${type.toString(16).padStart(2, '0')})`;
}

/** MIDI commands (high nibble of the status byte). */
export const Command = Object.freeze({
  NoteOff: 0x80,
  NoteOn: 0x90,
  KeyPressure: 0xa0,
  Control: 0xb0,
  ProgramChange: 0xc0,
  Pressure: 0xd0,
  PitchWheel: 0xe0,
  SysEx: 0xf0,
});

/** Controller numbers with a meaning in SCI (besides the standard MIDI ones). */
export const Controller = Object.freeze({
  ModWheel: 1,
  Volume: 7,
  Pan: 10,
  Sustain: 64,
  /** Number of voices the channel may use on the current device. */
  VoiceMapping: 0x4b,
  ResetOnPause: 0x4c,
  /** "Velocity / mute" control understood by some drivers. */
  Velocity: 0x4e,
  /** Channel 15: global reverb. */
  Reverb: 0x50,
  /** Channel 15: hold point (the song loops here while the script holds it). */
  Hold: 0x52,
  /** Any channel: cumulative cue, adds data2 to the sound object's dataInc. */
  Cue: 0x60,
  AllNotesOff: 0x7b,
});

/** Channel 15 is the control channel: program change n < 127 = cue (signal := n), 127 = loop point. */
export const CONTROL_CHANNEL = 15;
export const LOOP_PROGRAM = 127;
export const END_OF_TRACK = 0xfc;
export const TIMING_OVERFLOW = 0xf8;
/** SCI plays 60 ticks per second: a 30 PPQN division at 120 bpm. */
export const SCI_PPQN = 30;
export const STANDARD_TEMPO = 120;
export const SCI0_CHANNEL_COUNT = 16;
/** SCI1 hangs when a digital sample sits closer than this to the start of the resource. */
const MIN_DIGITAL_OFFSET = 0x24;
const SCI0_SAMPLE_HEADER_SIZE = 44;

const paramCount = (command) => (command === 0xc0 || command === 0xd0 ? 1 : 2);

// ---- model helpers ---------------------------------------------------------------------------

/** An empty sound for the given version (what "new sound resource" starts from). */
export function createSound(version) {
  return {
    format: version?.SoundFormat === SoundFormat.SCI1 ? SoundFormat.SCI1 : SoundFormat.SCI0,
    sci0Early: false,
    priority: null,
    tracks: [],
    channels: [],
    digital: null,
    cues: [],
    loopPoint: null,
    totalTicks: 0,
    tempo: STANDARD_TEMPO,
    division: SCI_PPQN,
    canSetTempo: false,
  };
}

export function createChannel(sound, number) {
  const channel = { id: sound.channels.length, number, flags: 0, poly: 0, priority: 0, voices: 0, events: [], endTick: 0 };
  sound.channels.push(channel);
  return channel;
}

export function makeEvent(tick, command, channel, data1 = 0, data2 = 0) {
  return { tick, command, channel, data1, data2 };
}

export function eventStatus(event) {
  return event.command === Command.SysEx ? 0xf0 : (event.command | (event.channel & 0x0f));
}

export function isNoteOn(event) { return event.command === Command.NoteOn && event.data2 > 0; }
export function isNoteOff(event) {
  return event.command === Command.NoteOff || (event.command === Command.NoteOn && event.data2 === 0);
}

/** Ticks per second for this sound (60 unless it is a not-yet-normalised MIDI import). */
export function ticksPerSecond(sound) {
  return (sound.tempo * sound.division) / 60;
}
export function ticksToSeconds(sound, ticks) { return ticks / ticksPerSecond(sound); }
export function secondsToTicks(sound, seconds) { return seconds * ticksPerSecond(sound); }

/** "mm:ss" length, as shown by the sound editor. */
export function formatSoundLength(sound) {
  const seconds = Math.round(ticksToSeconds(sound, sound.totalTicks));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export function getTrack(sound, deviceType) {
  return sound.tracks.find((t) => t.type === deviceType);
}

/**
 * The ids of the channels a device plays, in track order. Besides the track's own list this adds what
 * the interpreters play implicitly: the control channel (15) and, for SCI0, the rhythm channel (9) on
 * the MT-32 (pass { implicit: false } for exactly what the resource says).
 */
export function getDeviceChannelIds(sound, deviceType, { implicit = true } = {}) {
  const track = getTrack(sound, deviceType);
  const ids = track ? [...track.channelIds] : [];
  if (implicit) {
    for (const channel of sound.channels) {
      if (ids.includes(channel.id)) continue;
      const sameNumberPresent = ids.some((id) => sound.channels[id]?.number === channel.number);
      if (sameNumberPresent) continue;
      if (channel.number === CONTROL_CHANNEL && (track || sound.format === SoundFormat.SCI0)) ids.push(channel.id);
      else if (sound.format === SoundFormat.SCI0 && !sound.sci0Early && channel.number === 9 && deviceType === DeviceType.RolandMT32) ids.push(channel.id);
    }
  }
  return ids;
}

/** Whether the resource lists this channel for the device. `channelId === channels.length` addresses the digital channel. */
export function isChannelOn(sound, deviceType, channelId) {
  const track = getTrack(sound, deviceType);
  if (!track) return false;
  if (channelId >= sound.channels.length) return track.hasDigital;
  return track.channelIds.includes(channelId);
}

/** Bit mask of the MIDI channel numbers a device plays (bit n = channel n). */
export function getChannelMask(sound, deviceType) {
  let mask = 0;
  const track = getTrack(sound, deviceType);
  if (track) for (const id of track.channelIds) mask |= 1 << sound.channels[id].number;
  return mask;
}

export function deviceHasChannels(sound, deviceType) {
  const track = getTrack(sound, deviceType);
  return !!track && track.channelIds.some((id) => sound.channels[id].number !== CONTROL_CHANNEL);
}

/**
 * Merges channel event lists into one time-ordered list (ties keep the on-disk order where known,
 * otherwise the order of `channels`). Events are not copied.
 */
export function combineEvents(channels) {
  const lists = channels.map((c) => c.events);
  const pos = lists.map(() => 0);
  const out = [];
  for (;;) {
    let best = -1;
    let bestEvent = null;
    for (let i = 0; i < lists.length; i++) {
      const e = lists[i][pos[i]];
      if (!e) continue;
      if (!bestEvent || e.tick < bestEvent.tick
        || (e.tick === bestEvent.tick && (e.order ?? Infinity) < (bestEvent.order ?? Infinity))) {
        best = i;
        bestEvent = e;
      }
    }
    if (best < 0) break;
    out.push(bestEvent);
    pos[best]++;
  }
  return out;
}

/** All events a device plays, merged and time-ordered. */
export function getDeviceEvents(sound, deviceType, options) {
  return combineEvents(getDeviceChannelIds(sound, deviceType, options).map((id) => sound.channels[id]));
}

function isCueEvent(event) {
  if (event.command === Command.Control) return event.data1 === Controller.Cue;
  return event.command === Command.ProgramChange && event.channel === CONTROL_CHANNEL && event.data1 < LOOP_PROGRAM;
}
function isLoopEvent(event) {
  return event.command === Command.ProgramChange && event.channel === CONTROL_CHANNEL && event.data1 === LOOP_PROGRAM;
}

/**
 * Recomputes the derived fields (cues, loopPoint, totalTicks, channel ids) from the channels.
 * Call after editing events directly; the functions in sound-ops.js do it for you.
 */
export function refreshDerived(sound) {
  const cues = [];
  let loopPoint = null;
  let total = 0;
  sound.channels.forEach((channel, index) => {
    channel.id = index;
    let last = 0;
    for (const e of channel.events) {
      if (e.tick < last) throw new Error(`Sound channel ${index}: events are not in time order`);
      last = e.tick;
      if (isLoopEvent(e)) loopPoint = e.tick;
      else if (isCueEvent(e)) {
        cues.push(e.command === Command.Control
          ? { tick: e.tick, value: e.data2, cumulative: true, order: e.order }
          : { tick: e.tick, value: e.data1, cumulative: false, order: e.order });
      }
    }
    if (sound.format === SoundFormat.SCI1 || channel.endTick !== undefined) {
      channel.endTick = Math.max(channel.endTick ?? 0, last);
      total = Math.max(total, channel.endTick);
    }
    total = Math.max(total, last);
  });
  // Cues are listed in stream order (time, then on-disk order).
  cues.sort((a, b) => a.tick - b.tick || (a.order ?? Infinity) - (b.order ?? Infinity));
  sound.cues = cues.map(({ tick, value, cumulative }) => ({ tick, value, cumulative }));
  sound.loopPoint = loopPoint;
  if (sound.format === SoundFormat.SCI0) sound.totalTicks = Math.max(sound.totalTicks ?? 0, total);
  else sound.totalTicks = total;
  return sound;
}

// ---- event stream codec ----------------------------------------------------------------------

function canonicalDelta(delta) {
  const out = [];
  while (delta >= 240) {
    out.push(TIMING_OVERFLOW);
    delta -= 240;
  }
  out.push(delta);
  return out;
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Parses a delta-time / event stream up to its 0xFC end marker.
 * @returns {{ events: object[], endTick: number, end: number, terminated: boolean, endDelta: number[]|undefined }}
 *   `end` is the offset just past the end marker (or where parsing stopped).
 */
function readEventStream(data, start, limit) {
  const events = [];
  let pos = start;
  let tick = 0;
  let lastStatus = 0;
  let terminated = false;
  let endDelta;
  while (pos < limit) {
    const eventStart = pos;
    // Delta time: any number of 0xF8 (240 ticks each) followed by one plain byte.
    const deltaBytes = [];
    let delta = 0;
    let b = data[pos++];
    while (b === TIMING_OVERFLOW && pos < limit) {
      deltaBytes.push(b);
      delta += 240;
      b = data[pos++];
    }
    if (b === END_OF_TRACK) {
      // An end marker where a delta byte was expected (tools always write deltas of 240+ with 0xF8,
      // so this is not a 252 tick delay): the stream ends without a final delta byte.
      tick += delta;
      terminated = true;
      endDelta = deltaBytes;
      break;
    }
    if (b === TIMING_OVERFLOW) { // ran out of data inside the delta
      tick += delta + 240;
      break;
    }
    deltaBytes.push(b);
    delta += b;
    if (pos >= limit) { pos = eventStart; break; }

    let status = data[pos];
    let explicit = false;
    if (status & 0x80) {
      pos++;
      explicit = true;
    } else {
      status = lastStatus;
      if (!status) { pos = eventStart; break; } // data byte with no running status: corrupt
    }
    if (status === END_OF_TRACK) {
      tick += delta;
      terminated = true;
      if (!sameBytes(deltaBytes, canonicalDelta(delta))) endDelta = deltaBytes;
      break;
    }
    const command = status & 0xf0;
    const event = { tick: tick + delta, command, channel: status & 0x0f, data1: 0, data2: 0 };
    if (command === 0xf0) {
      if (status !== 0xf0) { pos = eventStart; break; } // unknown system message: stop here
      let endOfSysex = pos;
      while (endOfSysex < limit && data[endOfSysex] !== 0xf7) endOfSysex++;
      if (endOfSysex >= limit) { pos = eventStart; break; }
      event.channel = CONTROL_CHANNEL;
      event.sysex = data.slice(pos, endOfSysex + 1);
      pos = endOfSysex + 1;
    } else {
      const n = paramCount(command);
      if (pos + n > limit) { pos = eventStart; break; }
      event.data1 = data[pos++];
      if (n === 2) event.data2 = data[pos++];
      if (explicit && status === lastStatus) event.explicitStatus = true;
    }
    if (!sameBytes(deltaBytes, canonicalDelta(delta))) event.deltaBytes = deltaBytes;
    tick += delta;
    lastStatus = status;
    events.push(event);
  }
  return { events, endTick: tick, end: pos, terminated, endDelta };
}

function writeDelta(w, delta, hint) {
  if (hint) {
    let sum = 0;
    for (const b of hint) sum += b === TIMING_OVERFLOW ? 240 : b;
    if (sum === delta) {
      for (const b of hint) w.u8(b);
      return;
    }
  }
  for (const b of canonicalDelta(delta)) w.u8(b);
}

/**
 * Writes time-ordered events followed by the end marker.
 * @param {object} end { tick, terminated = true, endDelta }
 */
function writeEventStream(w, events, end) {
  let lastStatus = 0;
  let tick = 0;
  for (const e of events) {
    if (e.tick < tick) throw new Error('Sound events are not in time order');
    writeDelta(w, e.tick - tick, e.deltaBytes);
    tick = e.tick;
    const status = eventStatus(e);
    if (e.command === Command.SysEx) {
      w.u8(0xf0);
      if (e.sysex) w.bytes(e.sysex);
      if (!e.sysex || e.sysex[e.sysex.length - 1] !== 0xf7) w.u8(0xf7);
    } else {
      if (status !== lastStatus || e.explicitStatus) w.u8(status);
      w.u8(e.data1 & 0x7f);
      if (paramCount(e.command) === 2) w.u8(e.data2 & 0x7f);
    }
    lastStatus = status;
  }
  if (end.terminated === false) return;
  const endTick = Math.max(end.tick ?? 0, tick);
  if (end.endDelta && end.endDelta.every((b) => b === TIMING_OVERFLOW) && end.endDelta.length * 240 === endTick - tick) {
    for (const b of end.endDelta) w.u8(b); // marker in place of the final delta byte
  } else {
    writeDelta(w, endTick - tick, end.endDelta);
  }
  w.u8(END_OF_TRACK);
}

// ---- format detection ------------------------------------------------------------------------

/** Walks an SCI1 track header. Returns null unless the data is structurally a valid SCI1 sound. */
function parseSci1Header(data) {
  const tracks = [];
  let pos = 0;
  let minOffset = Infinity;
  for (;;) {
    if (pos >= data.length) return null;
    const type = data[pos++];
    if (type === 0xff) break;
    const track = { type, refs: [] };
    if (type === 0xf0) {
      if (pos + 7 > data.length) return null;
      track.raw = data.slice(pos, pos + 6);
      pos += 6;
      if (data[pos++] !== 0xff) return null;
    } else {
      for (;;) {
        if (pos >= data.length) return null;
        if (data[pos] === 0xff) { pos++; break; }
        if (pos + 6 > data.length) return null;
        const unknown = data[pos] | (data[pos + 1] << 8);
        const offset = data[pos + 2] | (data[pos + 3] << 8);
        const size = data[pos + 4] | (data[pos + 5] << 8);
        pos += 6;
        track.refs.push({ unknown, offset, size });
        if (offset < minOffset) minOffset = offset;
      }
    }
    tracks.push(track);
    if (tracks.length > 64) return null;
  }
  return { tracks, headerEnd: pos, minOffset };
}

function looksLikeSci1(data) {
  const header = parseSci1Header(data);
  if (!header) return false;
  let refs = 0;
  for (const track of header.tracks) {
    for (const ref of track.refs) {
      refs++;
      if (ref.offset < header.headerEnd || ref.offset >= data.length) return false;
      if (ref.offset + ref.size > data.length + 2) return false;
    }
  }
  return refs > 0;
}

function sci0StreamIsPlausible(data, headerSize) {
  if (data.length <= headerSize) return false;
  const result = readEventStream(data, headerSize, data.length);
  if (!result.terminated) return false;
  // Nothing but a digital sample (flag 2) or a few stray bytes may follow the end marker.
  return data[0] === 2 || data.length - result.end <= 16;
}

function looksLikeSci0(data) {
  if (data.length < 0x12 || data[0] > 2) return false;
  return sci0StreamIsPlausible(data, 0x21) || sci0StreamIsPlausible(data, 0x11);
}

/**
 * Works out the format of a sound resource from its bytes (the game-wide SoundFormat trait cannot
 * always be trusted: SCI01 / SCI1-EGA games use SCI1 sounds with SCI0-style resource maps).
 * The SCI1 track list is very distinctive, so it wins whenever it parses cleanly.
 * @param {Uint8Array} bytes
 * @param {number} [preferred] the format to assume when the data fits neither layout
 */
export function detectSoundFormat(bytes, preferred = SoundFormat.SCI0) {
  if (looksLikeSci1(bytes)) return SoundFormat.SCI1;
  if (looksLikeSci0(bytes)) return SoundFormat.SCI0;
  return preferred;
}

// ---- SCI0 ------------------------------------------------------------------------------------

function readSoundSci0(data, preferEarly = false) {
  const sound = createSound();
  sound.format = SoundFormat.SCI0;
  if (data.length < 0x11) throw new Error('Sound resource is too short to be an SCI0 sound');
  sound.digitalFlag = data[0];

  // Late SCI0 has 2 header bytes per channel (voices, play flags); early SCI0 only one.
  // When only one of the two parses cleanly that settles it; otherwise go by the game's SCI0 flavour.
  const lateOk = sci0StreamIsPlausible(data, 0x21);
  const earlyOk = sci0StreamIsPlausible(data, 0x11);
  const early = lateOk === earlyOk ? !!preferEarly : earlyOk;
  sound.sci0Early = early;
  const headerSize = early ? 0x11 : 0x21;

  const voices = [];
  const flags = [];
  for (let i = 0; i < SCI0_CHANNEL_COUNT; i++) {
    if (early) {
      const b = data[1 + i] ?? 0;
      voices.push(b >> 4);
      flags.push(b & 0x0f);
    } else {
      voices.push(data[1 + i * 2] ?? 0);
      flags.push(data[2 + i * 2] ?? 0);
    }
  }

  const stream = readEventStream(data, Math.min(headerSize, data.length), data.length);
  stream.events.forEach((e, i) => { e.order = i; });
  sound.totalTicks = stream.endTick;
  if (!stream.terminated) sound.unterminated = true;
  if (stream.endDelta) sound.endDelta = stream.endDelta;

  // One channel object per MIDI channel that has events or header information.
  const byNumber = new Map();
  for (const e of stream.events) {
    let list = byNumber.get(e.channel);
    if (!list) byNumber.set(e.channel, list = []);
    list.push(e);
  }
  const deviceBits = early ? 0x07 : 0xff;
  for (let n = 0; n < SCI0_CHANNEL_COUNT; n++) {
    if (!byNumber.has(n) && !voices[n] && !flags[n]) continue;
    const channel = createChannel(sound, n);
    channel.voices = voices[n];
    channel.flags = flags[n] & ~deviceBits; // early SCI0 keeps a "control / rhythm" bit here
    channel.events = byNumber.get(n) ?? [];
    channel.endTick = undefined;
  }
  for (let bit = 1; bit <= deviceBits; bit <<= 1) {
    const ids = sound.channels.filter((c) => flags[c.number] & bit).map((c) => c.id);
    if (ids.length) sound.tracks.push({ type: bit, channelIds: ids, hasDigital: false });
  }

  // Whatever follows the end marker: a digital sample (flag 2) or stray bytes.
  let pos = stream.end;
  if (pos < data.length) {
    let extraMarkers = 0;
    if (sound.digitalFlag === 2) {
      while (pos < data.length && data[pos] === END_OF_TRACK) { pos++; extraMarkers++; }
    }
    if (sound.digitalFlag === 2 && data.length - pos >= SCI0_SAMPLE_HEADER_SIZE) {
      const header = data.slice(pos, pos + SCI0_SAMPLE_HEADER_SIZE);
      const sampleData = data.slice(pos + SCI0_SAMPLE_HEADER_SIZE);
      sound.digital = {
        frequency: header[14] | (header[15] << 8),
        data: sampleData,
        sci0Header: header,
        sci0Length: header[32] | (header[33] << 8),
        sci0DataSize: sampleData.length,
      };
      if (extraMarkers) sound.digital.extraEndMarkers = extraMarkers;
      for (const track of sound.tracks) track.hasDigital = true;
    } else {
      sound.trailing = data.slice(stream.end);
    }
  }
  return refreshDerived(sound);
}

function writeSoundSci0(sound) {
  const w = new ByteWriter(4096);
  const hasDigital = !!sound.digital && sound.digital.data.length > 0;
  w.u8(hasDigital ? 2 : (sound.digitalFlag === 2 ? 0 : (sound.digitalFlag ?? 0)));

  const voices = new Array(SCI0_CHANNEL_COUNT).fill(0);
  const flags = new Array(SCI0_CHANNEL_COUNT).fill(0);
  const seen = new Set();
  for (const channel of sound.channels) {
    if (channel.number >= SCI0_CHANNEL_COUNT) throw new Error(`Invalid channel number ${channel.number}`);
    if (seen.has(channel.number)) throw new Error(`SCI0 sounds can only have one channel ${channel.number + 1}`);
    seen.add(channel.number);
    voices[channel.number] = channel.voices ?? 0;
    flags[channel.number] = channel.flags ?? 0;
  }
  for (const track of sound.tracks) {
    for (const id of track.channelIds) flags[sound.channels[id].number] |= track.type;
  }
  for (let n = 0; n < SCI0_CHANNEL_COUNT; n++) {
    if (sound.sci0Early) w.u8(((voices[n] & 0x0f) << 4) | (flags[n] & 0x0f));
    else w.u8(voices[n]).u8(flags[n]);
  }

  const events = combineEvents(sound.channels);
  writeEventStream(w, events, { tick: sound.totalTicks, terminated: !sound.unterminated, endDelta: sound.endDelta });

  if (hasDigital) {
    const d = sound.digital;
    for (let i = 0; i < (d.extraEndMarkers ?? 0); i++) w.u8(END_OF_TRACK);
    const header = d.sci0Header ? d.sci0Header.slice() : new Uint8Array(SCI0_SAMPLE_HEADER_SIZE);
    header[14] = d.frequency & 0xff;
    header[15] = (d.frequency >> 8) & 0xff;
    // Keep the stored length when it described the original data (it is occasionally off by a few bytes).
    const length = d.sci0Length !== undefined && d.sci0DataSize === d.data.length ? d.sci0Length : Math.min(d.data.length, 0xffff);
    header[32] = length & 0xff;
    header[33] = (length >> 8) & 0xff;
    w.bytes(header).bytes(d.data);
  } else if (sound.trailing) {
    w.bytes(sound.trailing);
  }
  return w.toUint8Array();
}

// ---- SCI1 ------------------------------------------------------------------------------------

function readSoundSci1(data) {
  const header = parseSci1Header(data);
  if (!header) throw new Error('Corrupt SCI1 sound resource (bad track list)');
  const sound = createSound();
  sound.format = SoundFormat.SCI1;

  // Each distinct (offset, size) pair is one channel; several tracks usually share channels.
  const segments = new Map();
  const segmentOf = (ref) => {
    const key = `${ref.offset}:${ref.size}`;
    let seg = segments.get(key);
    if (!seg) segments.set(key, seg = { offset: ref.offset, size: ref.size });
    return seg;
  };

  header.tracks.forEach((entry, index) => {
    if (entry.type === 0xf0) {
      // Not a device: the first byte is the sound's priority.
      if (sound.priority === null && index === 0) {
        sound.priority = entry.raw[0];
        if (entry.raw.subarray(1).some((b) => b)) sound.priorityExtra = entry.raw.slice(1);
        return;
      }
      sound.tracks.push({ type: 0xf0, channelIds: [], hasDigital: false, raw: entry.raw });
      return;
    }
    const track = { type: entry.type, channelIds: [], hasDigital: false };
    const order = [];
    let anyUnknown = false;
    for (const ref of entry.refs) {
      if (ref.unknown) anyUnknown = true;
      if (ref.offset >= data.length) { // points outside the resource: keep the reference, nothing to parse
        (track.badRefs ??= []).push({ index: order.length, ...ref });
        order.push(null);
        continue;
      }
      const seg = segmentOf(ref);
      if (seg.kind === undefined) {
        if (data[seg.offset] === 0xfe) {
          seg.kind = 'digital';
          if (!sound.digital) {
            const r = new ByteReader(data, seg.offset + 1);
            const d = { priority: 0, frequency: 0, data: new Uint8Array(0), start: 0, end: 0 };
            const available = Math.min(data.length, Math.max(seg.offset + seg.size, seg.offset)) - seg.offset;
            if (r.remaining >= 9) {
              d.priority = r.u8();
              d.frequency = r.u16();
              d.sizeField = r.u16();
              d.start = r.u16();
              d.end = r.u16();
              const dataEnd = Math.max(r.pos, Math.min(data.length, seg.offset + Math.max(available, 0)));
              d.data = data.slice(r.pos, Math.min(dataEnd, r.pos + d.sizeField));
              d.dataSize = d.data.length;
              if (r.pos + d.data.length < dataEnd) d.trailing = data.slice(r.pos + d.data.length, dataEnd);
            } else {
              d.raw = data.slice(seg.offset, seg.offset + available);
            }
            d.fileOrder = seg.offset;
            sound.digital = d;
            seg.primaryDigital = true;
          } else {
            // A second, different sample: kept verbatim so the resource still round-trips.
            seg.extra = { fileOrder: seg.offset, raw: data.slice(seg.offset, Math.min(data.length, seg.offset + seg.size)) };
            (sound.extraSegments ??= []).push(seg.extra);
          }
        } else {
          seg.kind = 'channel';
          const limit = Math.min(data.length, seg.offset + seg.size);
          const channel = createChannel(sound, 0);
          const b0 = data[seg.offset];
          const b1 = seg.offset + 1 < limit ? data[seg.offset + 1] : 0;
          channel.number = b0 & 0x0f;
          channel.flags = b0 >> 4;
          channel.poly = b1 & 0x0f;
          channel.priority = b1 >> 4;
          const stream = readEventStream(data, Math.min(seg.offset + 2, limit), limit);
          channel.events = stream.events;
          channel.endTick = stream.endTick;
          if (!stream.terminated) channel.unterminated = true;
          if (stream.endDelta) channel.endDelta = stream.endDelta;
          if (stream.end < limit) channel.trailing = data.slice(stream.end, limit);
          if (limit - seg.offset < 2) channel.headerBytes = limit - seg.offset;
          channel.fileOrder = seg.offset;
          seg.channel = channel;
        }
      }
      if (seg.kind === 'digital') {
        if (seg.primaryDigital) { track.hasDigital = true; order.push('digital'); }
        else { (track.extraRefs ??= []).push({ index: order.length, segment: seg.extra }); order.push(null); }
      } else {
        track.channelIds.push(seg.channel.id);
        order.push(seg.channel.id);
      }
    }
    // The digital channel is written last unless told otherwise.
    if (track.hasDigital && order[order.length - 1] !== 'digital') track.digitalIndex = order.indexOf('digital');
    if (anyUnknown) track.refUnknown = entry.refs.map((r) => r.unknown);
    sound.tracks.push(track);
  });

  // Remember bytes that no channel accounts for (alignment padding, mostly) so writing reproduces them.
  const ordered = [...segments.values()].sort((a, b) => a.offset - b.offset || a.size - b.size);
  let cursor = header.headerEnd;
  for (const seg of ordered) {
    const target = seg.kind === 'channel' ? seg.channel : (seg.primaryDigital ? sound.digital : seg.extra);
    if (!target) continue;
    if (seg.offset > cursor) target.padBefore = data.slice(cursor, seg.offset);
    else if (seg.offset < cursor) target.overlap = cursor - seg.offset;
    cursor = Math.max(cursor, Math.min(data.length, seg.offset + seg.size));
  }
  if (cursor < data.length) sound.trailing = data.slice(cursor);
  return refreshDerived(sound);
}

function writeSoundSci1(sound) {
  const tracks = sound.tracks.filter((t) => t.type === 0xf0 || t.channelIds.length || t.hasDigital || t.badRefs || t.extraRefs);
  const types = new Set();
  for (const t of tracks) {
    if (types.has(t.type)) throw new Error(`Sound has two tracks for device $${t.type.toString(16)}`);
    types.add(t.type);
  }
  const digital = sound.digital && (sound.digital.data?.length || sound.digital.raw) && tracks.some((t) => t.hasDigital)
    ? sound.digital : null;

  // Header size is known up front: every reference is 6 bytes.
  const refCount = (t) => t.channelIds.length + (t.hasDigital && digital ? 1 : 0) + (t.badRefs?.length ?? 0) + (t.extraRefs?.length ?? 0);
  let headerSize = 1;
  if (sound.priority !== null && sound.priority !== undefined) headerSize += 8;
  for (const t of tracks) headerSize += t.type === 0xf0 ? 8 : 2 + refCount(t) * 6;

  // Lay the channel data out in its original order; anything new goes last (digital after the channels).
  const segments = [];
  for (const channel of sound.channels) segments.push({ kind: 'channel', target: channel, key: channel.fileOrder ?? Infinity, rank: channel.id });
  if (digital) segments.push({ kind: 'digital', target: digital, key: digital.fileOrder ?? Infinity, rank: sound.channels.length });
  for (const extra of sound.extraSegments ?? []) segments.push({ kind: 'extra', target: extra, key: extra.fileOrder ?? Infinity, rank: sound.channels.length + 1 });
  segments.sort((a, b) => a.key - b.key || a.rank - b.rank);

  const body = new ByteWriter(4096);
  const place = new Map();
  for (const seg of segments) {
    const t = seg.target;
    if (t.padBefore) body.bytes(t.padBefore);
    if (seg.kind === 'digital' && !t.padBefore && body.tell() + headerSize < MIN_DIGITAL_OFFSET) {
      body.fill(0, MIN_DIGITAL_OFFSET - (body.tell() + headerSize));
    }
    if (t.overlap && body.tell() >= t.overlap) body.seek(body.tell() - t.overlap);
    const start = body.tell();
    if (seg.kind === 'channel') {
      const headerBytes = t.headerBytes ?? 2;
      if (headerBytes > 0) body.u8((t.number & 0x0f) | ((t.flags & 0x0f) << 4));
      if (headerBytes > 1) body.u8((t.poly & 0x0f) | ((t.priority & 0x0f) << 4));
      writeEventStream(body, t.events, { tick: t.endTick, terminated: !t.unterminated, endDelta: t.endDelta });
      if (t.trailing) body.bytes(t.trailing);
    } else if (seg.kind === 'digital') {
      if (t.raw) body.bytes(t.raw);
      else {
        // Untouched samples keep their header fields; new or edited ones get the editor's defaults.
        const pristine = t.sizeField !== undefined && t.dataSize === t.data.length;
        const size = pristine ? t.sizeField : Math.min(t.data.length, 0xffff);
        body.u8(0xfe).u8(t.priority ?? 0).u16(t.frequency).u16(size);
        body.u16(pristine ? t.start : 0).u16(pristine ? t.end : size).bytes(t.data);
        if (t.trailing) body.bytes(t.trailing);
      }
    } else {
      body.bytes(t.raw);
    }
    place.set(t, { offset: start + headerSize, size: body.tell() - start });
    body.seekEnd();
  }
  if (sound.trailing) body.bytes(sound.trailing);

  const w = new ByteWriter(headerSize + body.length);
  if (sound.priority !== null && sound.priority !== undefined) {
    w.u8(0xf0).u8(sound.priority);
    if (sound.priorityExtra) w.bytes(sound.priorityExtra.subarray(0, 5)); else w.fill(0, 5);
    w.u8(0xff);
  }
  for (const t of tracks) {
    w.u8(t.type);
    if (t.type === 0xf0) {
      w.bytes(t.raw ?? new Uint8Array(6)).u8(0xff);
      continue;
    }
    const refs = t.channelIds.map((id) => place.get(sound.channels[id]));
    if (t.hasDigital && digital) {
      const at = t.digitalIndex !== undefined && t.digitalIndex >= 0 && t.digitalIndex <= refs.length ? t.digitalIndex : refs.length;
      refs.splice(at, 0, place.get(digital));
    }
    const inserts = [
      ...(t.badRefs ?? []).map((r) => ({ index: r.index, ref: { offset: r.offset, size: r.size } })),
      ...(t.extraRefs ?? []).map((r) => ({ index: r.index, ref: place.get(r.segment) })),
    ].sort((a, b) => a.index - b.index);
    for (const ins of inserts) refs.splice(Math.min(ins.index, refs.length), 0, ins.ref);
    refs.forEach((ref, i) => {
      if (!ref) throw new Error('Sound track refers to a channel that does not exist');
      if (ref.offset > 0xffff || ref.size > 0xffff) throw new Error('Sound resource is too large (over 64K)');
      w.u16(t.refUnknown?.[i] ?? 0).u16(ref.offset).u16(ref.size);
    });
    w.u8(0xff);
  }
  w.u8(0xff);
  w.bytes(body.toUint8Array());
  return w.toUint8Array();
}

// ---- tempo normalisation ---------------------------------------------------------------------

/**
 * Returns a copy of the sound re-timed to SCI's fixed 60 ticks per second (30 PPQN at 120 bpm), which
 * is what gets stored in a resource. A no-op (same object) for sounds that are already native.
 */
export function normalizeTempo(sound) {
  if (sound.tempo === STANDARD_TEMPO && sound.division === SCI_PPQN) return sound;
  const scale = (SCI_PPQN * STANDARD_TEMPO) / (sound.division * Math.max(1, sound.tempo));
  const conv = (tick) => Math.round(tick * scale);
  const out = {
    ...sound,
    tempo: STANDARD_TEMPO,
    division: SCI_PPQN,
    canSetTempo: false,
    tracks: sound.tracks.map((t) => ({ ...t, channelIds: [...t.channelIds] })),
    channels: sound.channels.map((c) => ({
      ...c,
      endTick: c.endTick === undefined ? undefined : conv(c.endTick),
      events: c.events.map((e) => {
        const copy = { ...e, tick: conv(e.tick) };
        delete copy.deltaBytes;
        return copy;
      }),
    })),
    totalTicks: conv(sound.totalTicks),
  };
  return refreshDerived(out);
}

// ---- public codec ----------------------------------------------------------------------------

/**
 * Parses a sound resource.
 * @param {Uint8Array} bytes resource payload
 * @param {object} version SCI version traits; `version.SoundFormat` picks the layout. When the bytes
 *   clearly are the other layout (mis-detected game) that one is used instead; see `sound.format`.
 * @param {{ format?: number, sci0Early?: boolean }} [options] `format` forces a layout without sniffing;
 *   `sci0Early` picks the early SCI0 header (default: sniffed, then `version.HasOldSCI0ScriptHeader`)
 * @returns {object} Sound model (see the top of this file)
 */
export function readSound(bytes, version, options = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const format = options.format ?? detectSoundFormat(data, version?.SoundFormat ?? SoundFormat.SCI0);
  if (format === SoundFormat.SCI1) return readSoundSci1(data);
  return readSoundSci0(data, options.sci0Early ?? version?.HasOldSCI0ScriptHeader);
}

/**
 * Serialises a sound. The layout is `sound.format` (falling back to `version.SoundFormat`); MIDI imports
 * are re-timed to 60 ticks per second first.
 * @returns {Uint8Array}
 */
export function writeSound(sound, version) {
  const normalized = normalizeTempo(sound);
  const format = normalized.format ?? version?.SoundFormat ?? SoundFormat.SCI0;
  return format === SoundFormat.SCI1 ? writeSoundSci1(normalized) : writeSoundSci0(normalized);
}

/**
 * Things the sound editor warns about before saving (the save still works).
 * @returns {string[]}
 */
export function validateSound(sound) {
  const warnings = [];
  if (sound.cues.length && sound.loopPoint !== null) {
    warnings.push('Sound contains a loop point and at least one cue. Cues won\'t do anything if a loop point is specified.');
  }
  if (sound.cues.some((c) => c.tick !== 0 && c.value === 0)) {
    warnings.push('Sound contains a cue with a zero value after time 0. This won\'t trigger anything.');
  }
  if (!sound.tracks.some((t) => t.channelIds.length || t.hasDigital)) {
    warnings.push('No channels have been enabled for any sound devices, so no music will play.');
  }
  if (sound.digital && !sound.tracks.some((t) => t.hasDigital)) {
    warnings.push('This sound has a digital channel but it is not used by any devices. It will be lost on saving.');
  }
  return warnings;
}
