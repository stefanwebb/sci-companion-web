// Standard MIDI File import / export for Sound models (cf. SCICompanion's "import MIDI",
// Resources/SoundOperations.cpp + Sound.cpp).
//
// Import keeps the file's time division and plays it at the file's (fastest) tempo; the sound stays
// in that timing (sound.canSetTempo) until it is written, when writeSound() re-times it to SCI's
// 60 ticks per second. Tempo changes inside the file are folded into the event times.

import { ByteWriter } from '../core/stream.js';
import { SoundFormat } from '../core/version.js';
import {
  Command, Controller, CONTROL_CHANNEL, LOOP_PROGRAM, DeviceType, STANDARD_TEMPO,
  createSound, createChannel, refreshDerived, getDeviceChannelIds, getTrack, eventStatus, sci0Devices,
} from '../resources/sound.js';
import { defaultImportDevices, ensureChannelPreamble, setChannelOn, setLoopPoint, addCue } from '../resources/sound-ops.js';

const MICROSECONDS_PER_MINUTE = 60000000;

class MidiReader {
  constructor(data) {
    this.data = data;
    this.pos = 0;
  }
  get eof() { return this.pos >= this.data.length; }
  u8() {
    if (this.pos >= this.data.length) throw new Error('Unexpected end of MIDI file');
    return this.data[this.pos++];
  }
  u16() { return (this.u8() << 8) | this.u8(); }
  u32() { return ((this.u8() << 24) | (this.u8() << 16) | (this.u8() << 8) | this.u8()) >>> 0; }
  varLen() {
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const b = this.u8();
      value = (value << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return value;
  }
  bytes(n) {
    if (this.pos + n > this.data.length) throw new Error('Unexpected end of MIDI file');
    const out = this.data.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
}

/**
 * Low level SMF parser.
 * @param {Uint8Array} bytes
 * @returns {{ format: number, division: number, tracks: Array<{ events: object[], length: number }> }}
 *   Track events have absolute `tick` and are one of
 *   { tick, command, channel, data1, data2 }            channel message
 *   { tick, meta: type, data: Uint8Array }              meta event (tempo = 0x51, cue point = 0x07, ...)
 *   { tick, sysex: Uint8Array }                         system exclusive (payload after the length)
 */
export function parseMidiFile(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const r = new MidiReader(data);
  if (data.length < 14 || r.u32() !== 0x4d546864) throw new Error('Not a MIDI file (missing MThd header)');
  const headerLength = r.u32();
  if (headerLength < 6) throw new Error('Corrupt MIDI file (bad header size)');
  const format = r.u16();
  const trackCount = r.u16();
  const division = r.u16();
  r.pos += headerLength - 6;
  if (format !== 0 && format !== 1) throw new Error('Only type 0 and type 1 MIDI files are supported');
  if (division & 0x8000) throw new Error('MIDI files with SMPTE time division are not supported');
  if (division === 0) throw new Error('Corrupt MIDI file (time division is zero)');

  const tracks = [];
  while (tracks.length < trackCount && r.pos + 8 <= data.length) {
    const id = r.u32();
    const size = r.u32();
    const end = Math.min(data.length, r.pos + size);
    if (id !== 0x4d54726b) { // not "MTrk": skip unknown chunks
      r.pos = end;
      continue;
    }
    const events = [];
    let tick = 0;
    let running = 0;
    try {
      while (r.pos < end) {
        tick += r.varLen();
        let status = r.data[r.pos];
        if (status & 0x80) r.pos++;
        else status = running;
        if (!status) throw new Error('Corrupt MIDI file (data byte without status)');
        const command = status & 0xf0;
        if (command !== 0xf0) {
          running = status;
          const data1 = r.u8();
          const data2 = command === 0xc0 || command === 0xd0 ? 0 : r.u8();
          events.push({ tick, command, channel: status & 0x0f, data1: data1 & 0x7f, data2: data2 & 0x7f });
        } else if (status === 0xff) {
          const type = r.u8();
          const length = r.varLen();
          events.push({ tick, meta: type, data: r.bytes(Math.min(length, end - r.pos)) });
        } else if (status === 0xf0 || status === 0xf7) {
          const length = r.varLen();
          events.push({ tick, sysex: r.bytes(Math.min(length, end - r.pos)) });
          running = 0;
        } else {
          // System common / realtime messages do not belong in files; skip their data bytes.
          const skip = status === 0xf2 ? 2 : (status === 0xf1 || status === 0xf3 ? 1 : 0);
          r.pos += skip;
        }
      }
    } catch (e) {
      if (!events.length) throw e; // otherwise keep what we could read of a truncated track
    }
    r.pos = end;
    tracks.push({ events, length: tick });
  }
  if (!tracks.length) throw new Error('The MIDI file contains no tracks');
  return { format, division, tracks };
}

function metaText(data) {
  let s = '';
  for (const b of data) s += String.fromCharCode(b);
  return s;
}

/**
 * Builds a function mapping file ticks to seconds from the tempo changes.
 * @param {Array<{ tick: number, usPerQuarter: number }>} tempos sorted by tick
 */
function makeTickToSeconds(tempos, division) {
  const points = [{ tick: 0, seconds: 0, usPerQuarter: 500000 }];
  for (const t of tempos) {
    const last = points[points.length - 1];
    const seconds = last.seconds + ((t.tick - last.tick) * last.usPerQuarter) / (division * 1e6);
    if (t.tick === last.tick) last.usPerQuarter = t.usPerQuarter;
    else points.push({ tick: t.tick, seconds, usPerQuarter: t.usPerQuarter });
  }
  return (tick) => {
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (points[mid].tick <= tick) lo = mid; else hi = mid - 1;
    }
    const p = points[lo];
    return p.seconds + ((tick - p.tick) * p.usPerQuarter) / (division * 1e6);
  };
}

/**
 * Imports a Standard MIDI File (type 0 or 1) as a new Sound.
 *
 * - Events are grouped per MIDI channel; each channel gets the "program, volume, pan" preamble SCI expects.
 * - The sound plays at the file's tempo. With several tempos the fastest one becomes the sound's
 *   tempo and event times are stretched so the music sounds the same.
 * - Cue point meta events (type 7) named "loop" set the loop point; any other name adds a cue
 *   ("+n" = cumulative with value n, "n" = non-cumulative; value 0 when no number is given).
 * - MIDI channel 16 is SCI's control channel: its program changes are cues (127 = loop point).
 * - SCI0: every device plays every channel. SCI1: the channels are enabled for `devices`.
 *
 * @param {Uint8Array} bytes
 * @param {object} version SCI version traits (SoundFormat decides the model's format)
 * @param {{ devices?: number[] }} [options] SCI1 devices to enable (default AdLib, General MIDI, MT-32)
 * @returns {object} Sound with canSetTempo = true
 */
export function importMidi(bytes, version, options = {}) {
  const midi = parseMidiFile(bytes);
  const sound = createSound(version);
  const { division } = midi;

  // Gather tempo changes, markers and channel events from all tracks.
  const tempos = [];
  const markers = [];
  const channelEvents = [];
  let length = 0;
  let sequence = 0;
  for (const track of midi.tracks) {
    length = Math.max(length, track.length);
    for (const e of track.events) {
      if (e.meta === 0x51 && e.data.length === 3) {
        const usPerQuarter = (e.data[0] << 16) | (e.data[1] << 8) | e.data[2];
        if (usPerQuarter > 0) tempos.push({ tick: e.tick, usPerQuarter });
      } else if (e.meta === 0x07) {
        const name = metaText(e.data).trim();
        if (name) markers.push({ tick: e.tick, name });
      } else if (e.command !== undefined) {
        channelEvents.push({ ...e, sequence: sequence++ });
      }
    }
  }
  tempos.sort((a, b) => a.tick - b.tick);
  channelEvents.sort((a, b) => a.tick - b.tick || a.sequence - b.sequence);

  // The sound gets one tempo: the fastest in the file (120 when the file has none).
  let bpm = STANDARD_TEMPO;
  if (tempos.length) bpm = Math.max(...tempos.map((t) => MICROSECONDS_PER_MINUTE / t.usPerQuarter));
  const tempo = Math.max(1, Math.min(0xffff, Math.round(bpm)));
  const uniform = tempos.every((t) => t.usPerQuarter === tempos[0].usPerQuarter) && (!tempos.length || tempos[0].tick === 0);
  let convert = (tick) => tick;
  if (!uniform) {
    const toSeconds = makeTickToSeconds(tempos, division);
    convert = (tick) => Math.round((toSeconds(tick) * tempo * division) / 60);
  }

  const byNumber = new Map();
  for (const e of channelEvents) {
    let list = byNumber.get(e.channel);
    if (!list) byNumber.set(e.channel, list = []);
    list.push({ tick: convert(e.tick), command: e.command, channel: e.channel, data1: e.data1, data2: e.data2 });
  }
  const endTick = convert(length);
  for (const number of [...byNumber.keys()].sort((a, b) => a - b)) {
    const channel = createChannel(sound, number);
    channel.events = byNumber.get(number);
    channel.endTick = sound.format === SoundFormat.SCI1 ? endTick : undefined;
    if (number !== CONTROL_CHANNEL) ensureChannelPreamble(channel);
    if (number === 9 && sound.format === SoundFormat.SCI1) channel.flags = 2; // rhythm channel: never remapped
  }
  sound.totalTicks = endTick;
  sound.division = division;
  sound.tempo = tempo;
  sound.canSetTempo = true;

  if (sound.format === SoundFormat.SCI1) {
    const devices = options.devices ?? defaultImportDevices(SoundFormat.SCI1);
    for (const device of new Set(devices)) {
      for (const channel of sound.channels) setChannelOn(sound, device, channel.id, true);
    }
  } else {
    for (const device of sci0Devices) {
      for (const channel of sound.channels) setChannelOn(sound, device.type, channel.id, true);
    }
  }
  refreshDerived(sound);

  for (const marker of markers) {
    const tick = convert(marker.tick);
    if (marker.name.toLowerCase() === 'loop') {
      setLoopPoint(sound, tick);
    } else {
      const cumulative = marker.name[0] === '+';
      const value = parseInt(cumulative ? marker.name.slice(1) : marker.name, 10);
      addCue(sound, { tick, value: Number.isFinite(value) ? value : 0, cumulative });
    }
  }
  return sound;
}

function writeVarLen(w, value) {
  const bytes = [value & 0x7f];
  let v = value >>> 7;
  while (v) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  for (const b of bytes) w.u8(b);
}

function writeTrack(out, items, endTick) {
  const w = new ByteWriter(1024);
  let tick = 0;
  let running = 0;
  for (const item of items) {
    writeVarLen(w, Math.max(0, item.tick - tick));
    tick = Math.max(tick, item.tick);
    if (item.meta !== undefined) {
      w.u8(0xff).u8(item.meta);
      writeVarLen(w, item.data.length);
      w.bytes(item.data);
      running = 0;
    } else if (item.sysex) {
      w.u8(0xf0);
      writeVarLen(w, item.sysex.length);
      w.bytes(item.sysex);
      running = 0;
    } else {
      const status = eventStatus(item);
      if (status !== running) w.u8(status);
      running = status;
      w.u8(item.data1 & 0x7f);
      if (item.command !== 0xc0 && item.command !== 0xd0) w.u8(item.data2 & 0x7f);
    }
  }
  writeVarLen(w, Math.max(0, endTick - tick));
  w.u8(0xff).u8(0x2f).u8(0);
  out.u32be(0x4d54726b).u32be(w.length).bytes(w.toUint8Array());
}

const textBytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/** The device exportMidi() uses when none is given: General MIDI, then MT-32, then AdLib, then whatever exists. */
export function defaultExportDevice(sound) {
  const preferred = sound.format === SoundFormat.SCI1
    ? [DeviceType.SCI1_GM, DeviceType.SCI1_RolandGM, DeviceType.SCI1_Adlib]
    : (sound.sci0Early ? [0x01] : [DeviceType.NewGM, DeviceType.RolandMT32, DeviceType.Adlib]);
  for (const type of preferred) {
    const track = getTrack(sound, type);
    if (track && track.channelIds.length) return type;
  }
  const any = sound.tracks.find((t) => t.type !== 0xf0 && t.channelIds.length);
  return any ? any.type : null;
}

/**
 * Exports a sound as a type 1 Standard MIDI File: a tempo track followed by one track per channel.
 * The file uses the sound's own division and tempo (30 PPQN at 120 bpm for native resources, i.e.
 * 60 ticks per second), so importing it again gives back the same event times.
 *
 * @param {object} sound
 * @param {{ device?: number, channelIds?: number[], markers?: boolean }} [options]
 *   device      export the channels this device plays (default: defaultExportDevice)
 *   channelIds  or: export exactly these channels
 *   markers     write loop point / cues as cue point meta events ("loop", "n", "+n") instead of the raw
 *               channel 16 events (default false: the raw events survive a re-import unchanged)
 * @returns {Uint8Array}
 */
export function exportMidi(sound, options = {}) {
  let ids = options.channelIds;
  if (!ids) {
    const device = options.device ?? defaultExportDevice(sound);
    ids = device === null || device === undefined
      ? sound.channels.filter((c, i, all) => all.findIndex((x) => x.number === c.number) === i).map((c) => c.id)
      : getDeviceChannelIds(sound, device);
  }
  const channels = ids.map((id) => sound.channels[id]).filter(Boolean);
  const useMarkers = !!options.markers;

  const out = new ByteWriter(4096);
  out.u32be(0x4d546864).u32be(6).u16be(1).u16be(channels.length + 1).u16be(sound.division);

  const usPerQuarter = Math.round(MICROSECONDS_PER_MINUTE / Math.max(1, sound.tempo));
  const conductor = [{ tick: 0, meta: 0x51, data: Uint8Array.of((usPerQuarter >> 16) & 0xff, (usPerQuarter >> 8) & 0xff, usPerQuarter & 0xff) }];
  if (useMarkers) {
    const marks = sound.cues
      .filter((c) => !(c.tick === 0 && c.value === 0 && !c.cumulative))
      .map((c) => ({ tick: c.tick, meta: 0x07, data: textBytes(`${c.cumulative ? '+' : ''}${c.value}`) }));
    if (sound.loopPoint !== null) marks.push({ tick: sound.loopPoint, meta: 0x07, data: textBytes('loop') });
    marks.sort((a, b) => a.tick - b.tick);
    conductor.push(...marks);
  }
  writeTrack(out, conductor, sound.totalTicks);

  for (const channel of channels) {
    let events = channel.events;
    if (useMarkers) {
      events = events.filter((e) => !(e.command === Command.Control && e.data1 === Controller.Cue)
        && !(e.command === Command.ProgramChange && e.channel === CONTROL_CHANNEL && e.data1 <= LOOP_PROGRAM));
    }
    const items = events.map((e) => (e.command === Command.SysEx
      ? { tick: e.tick, sysex: e.sysex ?? new Uint8Array(0) }
      : e));
    writeTrack(out, items, Math.max(channel.endTick ?? 0, sound.totalTicks));
  }
  return out.toUint8Array();
}
