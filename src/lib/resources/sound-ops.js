// Editing operations on Sound models (see sound.js for the model), covering what SCICompanion's
// sound editor offers: per-device channel participation, loop point, cue points, tempo of MIDI
// imports, the digital sample, plus a few channel level conveniences (volume / pan / instrument,
// removing a channel).
//
// Every operation mutates the sound it is given and keeps the derived fields (cues, loopPoint,
// totalTicks) up to date. Take a structuredClone() first when you need an undo step.

import {
  SoundFormat, DeviceType, Command, Controller, CONTROL_CHANNEL, LOOP_PROGRAM, STANDARD_TEMPO, SCI_PPQN,
  createChannel, makeEvent, refreshDerived, getTrack, isChannelOn, sci1Devices, sci0Devices, sci0EarlyDevices,
} from './sound.js';

/** Devices a freshly imported MIDI file is enabled for (as in the original editor). */
export function defaultImportDevices(format) {
  return format === SoundFormat.SCI1
    ? [DeviceType.SCI1_Adlib, DeviceType.SCI1_GM, DeviceType.SCI1_RolandGM]
    : [DeviceType.Adlib, DeviceType.NewGM, DeviceType.RolandMT32];
}

/** Devices that get the digital channel when a sample is imported into an SCI1 sound. */
export const defaultDigitalDevices = Object.freeze([
  DeviceType.SCI1_Adlib, DeviceType.SCI1_GM, DeviceType.SCI1_GameBlaster, DeviceType.SCI1_RolandGM,
  DeviceType.SCI1_PCSpeaker, DeviceType.SCI1_Tandy, DeviceType.SCI1_AmigaMac, DeviceType.SCI1_Unknown08,
  DeviceType.SCI1_Unknown0b,
]);

/** Highest sample rate the SCI1 in-sound digital channel is imported at. */
export const MAX_SCI1_SAMPLE_RATE = 11025;

function validDevice(sound, deviceType) {
  const list = sound.format === SoundFormat.SCI1 ? sci1Devices : (sound.sci0Early ? sci0EarlyDevices : sci0Devices);
  return list.some((d) => d.type === deviceType);
}

// ---- channels / devices ----------------------------------------------------------------------

/**
 * Turns a channel on or off for a device. `channelId === sound.channels.length` addresses the digital
 * sample channel. A device plays at most one channel per MIDI channel number, so turning on a second
 * channel with the same number is refused.
 * @returns {boolean} whether anything changed
 */
export function setChannelOn(sound, deviceType, channelId, on) {
  if (deviceType === DeviceType.Digital) return false;
  if (!validDevice(sound, deviceType)) throw new Error(`Device $${deviceType.toString(16)} does not exist in this sound format`);
  const isDigital = channelId >= sound.channels.length;
  let changed = false;
  let track = getTrack(sound, deviceType);
  if (!track) {
    if (!on) return false;
    track = { type: deviceType, channelIds: [], hasDigital: false };
    sound.tracks.push(track);
    changed = true;
    // A new SCI1 track needs the control channel too, or cues and loops would not reach this device.
    // (SCI0 always plays channel 15, it has no play flags of its own.)
    if (sound.format === SoundFormat.SCI1 && (isDigital || sound.channels[channelId].number !== CONTROL_CHANNEL)) {
      const control = sound.channels.find((c) => c.number === CONTROL_CHANNEL);
      if (control) track.channelIds.push(control.id);
    }
  }
  if (isDigital) {
    if (track.hasDigital !== !!on) {
      track.hasDigital = !!on;
      changed = true;
    }
  } else if (on) {
    const number = sound.channels[channelId].number;
    const taken = track.channelIds.some((id) => sound.channels[id].number === number);
    const skip = sound.format === SoundFormat.SCI0 && number === CONTROL_CHANNEL;
    if (!taken && !skip) {
      track.channelIds.push(channelId);
      changed = true;
    }
  } else {
    const at = track.channelIds.indexOf(channelId);
    if (at >= 0) {
      track.channelIds.splice(at, 1);
      changed = true;
    }
  }
  return changed;
}

export function toggleChannel(sound, deviceType, channelId) {
  return setChannelOn(sound, deviceType, channelId, !isChannelOn(sound, deviceType, channelId));
}

/** The "all channels" checkbox: every channel on (or off) for a device. */
export function setAllChannelsOn(sound, deviceType, on) {
  let changed = false;
  for (const channel of sound.channels) changed = setChannelOn(sound, deviceType, channel.id, on) || changed;
  return changed;
}

/** Deletes a channel (and its events) from the sound and from every track. */
export function removeChannel(sound, channelId) {
  if (channelId < 0 || channelId >= sound.channels.length) return false;
  sound.channels.splice(channelId, 1);
  for (const track of sound.tracks) {
    track.channelIds = track.channelIds.filter((id) => id !== channelId).map((id) => (id > channelId ? id - 1 : id));
  }
  if (sound.format === SoundFormat.SCI0) sound.totalTicks = 0; // recomputed from what is left
  refreshDerived(sound);
  return true;
}

/** Changes header properties of a channel: { number, poly, priority, flags, voices }. */
export function setChannelProperties(sound, channelId, props) {
  const channel = sound.channels[channelId];
  if (!channel) return false;
  let changed = false;
  for (const key of ['poly', 'priority', 'flags', 'voices']) {
    if (props[key] !== undefined && props[key] !== channel[key]) {
      channel[key] = props[key];
      changed = true;
    }
  }
  if (props.number !== undefined && props.number !== channel.number) {
    if (props.number < 0 || props.number > 15) throw new Error('Channel number must be between 0 and 15');
    if (sound.format === SoundFormat.SCI0 && sound.channels.some((c) => c.number === props.number)) {
      throw new Error(`Channel ${props.number + 1} is already in use`);
    }
    for (const e of channel.events) if (e.channel === channel.number) e.channel = props.number;
    channel.number = props.number;
    changed = true;
    refreshDerived(sound);
  }
  return changed;
}

function firstNoteIndex(events) {
  const i = events.findIndex((e) => e.command === Command.NoteOn);
  return i < 0 ? events.length : i;
}

const initialRank = (e) => {
  if (e.command === Command.ProgramChange) return 0;
  if (e.command === Command.Control && e.data1 === Controller.Volume) return 1;
  if (e.command === Command.Control && e.data1 === Controller.Pan) return 2;
  return 3;
};

function setInitialEvent(sound, channelId, match, create) {
  const channel = sound.channels[channelId];
  if (!channel) return false;
  const limit = firstNoteIndex(channel.events);
  for (let i = 0; i < limit; i++) {
    const e = channel.events[i];
    if (match(e)) return create(e);
  }
  // Not there yet: insert at tick 0, keeping the conventional "program, volume, pan" order.
  const event = create(null);
  let at = 0;
  while (at < channel.events.length && channel.events[at].tick === 0 && initialRank(channel.events[at]) < initialRank(event)) at++;
  channel.events.splice(at, 0, event);
  return true;
}

/** Sets the channel's initial volume (controller 7 before the first note), 0..127. */
export function setChannelVolume(sound, channelId, volume) {
  const channel = sound.channels[channelId];
  return setInitialEvent(sound, channelId,
    (e) => e.command === Command.Control && e.data1 === Controller.Volume,
    (e) => {
      if (!e) return makeEvent(0, Command.Control, channel.number, Controller.Volume, volume & 0x7f);
      const changed = e.data2 !== (volume & 0x7f);
      e.data2 = volume & 0x7f;
      return changed;
    });
}

/** Sets the channel's initial pan (controller 10 before the first note), 0..127 with 64 = centre. */
export function setChannelPan(sound, channelId, pan) {
  const channel = sound.channels[channelId];
  return setInitialEvent(sound, channelId,
    (e) => e.command === Command.Control && e.data1 === Controller.Pan,
    (e) => {
      if (!e) return makeEvent(0, Command.Control, channel.number, Controller.Pan, pan & 0x7f);
      const changed = e.data2 !== (pan & 0x7f);
      e.data2 = pan & 0x7f;
      return changed;
    });
}

/** Sets the channel's initial instrument (program change before the first note), 0..127. */
export function setChannelInstrument(sound, channelId, program) {
  const channel = sound.channels[channelId];
  if (channel && channel.number === CONTROL_CHANNEL) throw new Error('Channel 16 is the control channel: its program changes are cues');
  return setInitialEvent(sound, channelId,
    (e) => e.command === Command.ProgramChange,
    (e) => {
      if (!e) return makeEvent(0, Command.ProgramChange, channel.number, program & 0x7f, 0);
      const changed = e.data1 !== (program & 0x7f);
      e.data1 = program & 0x7f;
      return changed;
    });
}

/** The initial program / volume / pan of a channel (what the three setters above change), or null each. */
export function getChannelSettings(sound, channelId) {
  const channel = sound.channels[channelId];
  const out = { program: null, volume: null, pan: null };
  if (!channel) return out;
  const limit = firstNoteIndex(channel.events);
  for (let i = 0; i < limit; i++) {
    const e = channel.events[i];
    if (e.command === Command.ProgramChange && out.program === null && channel.number !== CONTROL_CHANNEL) out.program = e.data1;
    else if (e.command === Command.Control && e.data1 === Controller.Volume && out.volume === null) out.volume = e.data2;
    else if (e.command === Command.Control && e.data1 === Controller.Pan && out.pan === null) out.pan = e.data2;
  }
  return out;
}

/**
 * SCI reads a channel's first program change, volume and pan as its initial state, in that order.
 * Moves the first of each (found before the first note) to the very start, creating defaults
 * (program 0, volume 127, pan 64) for missing ones. Used after importing MIDI.
 */
export function ensureChannelPreamble(channel) {
  const events = channel.events;
  let program = null;
  let volume = null;
  let pan = null;
  for (let i = 0; i < events.length && !(program && volume && pan);) {
    const e = events[i];
    if (e.command === Command.NoteOn) break;
    if (e.command === Command.ProgramChange && !program) { program = events.splice(i, 1)[0]; continue; }
    if (e.command === Command.Control && e.data1 === Controller.Volume && !volume) { volume = events.splice(i, 1)[0]; continue; }
    if (e.command === Command.Control && e.data1 === Controller.Pan && !pan) { pan = events.splice(i, 1)[0]; continue; }
    i++;
  }
  program ??= makeEvent(0, Command.ProgramChange, channel.number, 0, 0);
  volume ??= makeEvent(0, Command.Control, channel.number, Controller.Volume, 127);
  pan ??= makeEvent(0, Command.Control, channel.number, Controller.Pan, 64);
  for (const e of [program, volume, pan]) {
    e.tick = 0;
    delete e.order;
    delete e.deltaBytes;
  }
  events.unshift(program, volume, pan);
  return channel;
}

// ---- control channel: loop point and cues ----------------------------------------------------

const preamble = () => [
  makeEvent(0, Command.ProgramChange, CONTROL_CHANNEL, 0, 0),
  makeEvent(0, Command.Control, CONTROL_CHANNEL, Controller.Reverb, 127),
  makeEvent(0, Command.Control, CONTROL_CHANNEL, Controller.Pan, 64),
];

const isPreambleEvent = (e) => e.tick === 0 && e.channel === CONTROL_CHANNEL
  && ((e.command === Command.ProgramChange && e.data1 === 0)
    || (e.command === Command.Control && e.data1 === Controller.Reverb && e.data2 === 127)
    || (e.command === Command.Control && e.data1 === Controller.Pan && e.data2 === 64));

/** The cue every sound with cues or a loop starts with (signal 0 at tick 0); it cannot be removed on its own. */
export function isMandatoryCue(cue) {
  return cue.tick === 0 && cue.value === 0 && !cue.cumulative;
}

/** Finds or creates channel 15. In SCI1 it is added to every track so each device sees cues and loops. */
export function ensureControlChannel(sound) {
  let control = sound.channels.find((c) => c.number === CONTROL_CHANNEL);
  if (!control) {
    control = createChannel(sound, CONTROL_CHANNEL);
    if (sound.format === SoundFormat.SCI0) control.endTick = undefined;
    if (sound.format === SoundFormat.SCI1) {
      for (const track of sound.tracks) if (track.type !== 0xf0) track.channelIds.push(control.id);
    }
  }
  return control;
}

function clampCue(cue) {
  const cumulative = !!cue.cumulative;
  const max = cumulative ? 127 : 126; // 127 as a program change means "loop point"
  return { tick: Math.max(0, Math.round(cue.tick)), value: Math.max(0, Math.min(max, cue.value | 0)), cumulative };
}

/**
 * Rewrites the control channel so that the sound has exactly the given loop point and cues.
 * Cue events that live on other channels (controller 0x60 can sit anywhere) are moved to channel 15.
 */
function rebuildControlEvents(sound, cues, loopPoint) {
  const wanted = cues.map(clampCue).filter((c) => !isMandatoryCue(c));
  const needControl = wanted.length > 0 || loopPoint !== null;
  let control = sound.channels.find((c) => c.number === CONTROL_CHANNEL);
  if (!control && !needControl) {
    for (const channel of sound.channels) {
      channel.events = channel.events.filter((e) => !(e.command === Command.Control && e.data1 === Controller.Cue));
    }
    return refreshDerived(sound);
  }
  control ??= ensureControlChannel(sound);

  for (const channel of sound.channels) {
    channel.events = channel.events.filter((e) => {
      if (e.command === Command.Control && e.data1 === Controller.Cue) return false;
      if (channel !== control) return true;
      return !(e.command === Command.ProgramChange && e.channel === CONTROL_CHANNEL);
    });
  }

  // The preamble is regenerated below when it is needed; other control events are left alone.
  const rest = needControl ? control.events.filter((e) => !isPreambleEvent(e)) : control.events;
  const extra = wanted.map((c) => (c.cumulative
    ? makeEvent(c.tick, Command.Control, CONTROL_CHANNEL, Controller.Cue, c.value)
    : makeEvent(c.tick, Command.ProgramChange, CONTROL_CHANNEL, c.value, 0)));
  if (loopPoint !== null) extra.push(makeEvent(Math.max(0, Math.round(loopPoint)), Command.ProgramChange, CONTROL_CHANNEL, LOOP_PROGRAM, 0));
  extra.sort((a, b) => a.tick - b.tick);

  // Without these three events up front the interpreter hangs on sounds that have cues or a loop.
  const merged = needControl ? preamble() : [];
  let i = 0;
  let j = 0;
  while (i < rest.length || j < extra.length) {
    if (j < extra.length && (i >= rest.length || extra[j].tick <= rest[i].tick)) merged.push(extra[j++]);
    else merged.push(rest[i++]);
  }
  control.events = merged;
  return refreshDerived(sound);
}

/**
 * Sets (tick) or clears (null) the loop point: where playback resumes after the end of the sound.
 * @returns {boolean} whether anything changed
 */
export function setLoopPoint(sound, tick) {
  const value = tick === null || tick === undefined ? null : Math.max(0, Math.round(tick));
  if (value === sound.loopPoint) return false;
  rebuildControlEvents(sound, sound.cues, value);
  return true;
}

function findCue(sound, cue, from = 0) {
  const c = clampCue(cue);
  for (let i = from; i < sound.cues.length; i++) {
    const x = sound.cues[i];
    if (x.tick === c.tick && x.value === c.value && x.cumulative === c.cumulative) return i;
  }
  return from > 0 ? findCue(sound, cue, 0) : -1;
}

/**
 * Adds a cue point { tick, value, cumulative }. Non-cumulative cues set the sound object's `signal`
 * to value (0..126); cumulative cues add value to its `dataInc`.
 * @returns {number} index of the new cue in sound.cues
 */
export function addCue(sound, cue) {
  if (isMandatoryCue(clampCue(cue))) {
    // The editor's "add cue" starts from cue 0 at time 0, which is the cue the control channel's
    // mandatory preamble provides.
    if (!sound.cues.some(isMandatoryCue)) {
      const control = ensureControlChannel(sound);
      control.events = [...preamble(), ...control.events.filter((e) => !isPreambleEvent(e))];
      refreshDerived(sound);
    }
    return sound.cues.findIndex(isMandatoryCue);
  }
  const before = sound.cues.length;
  rebuildControlEvents(sound, [...sound.cues, cue], sound.loopPoint);
  // Among identical cues the new one is the last.
  const c = clampCue(cue);
  let index = -1;
  sound.cues.forEach((x, i) => { if (x.tick === c.tick && x.value === c.value && x.cumulative === c.cumulative) index = i; });
  return sound.cues.length > before || index >= 0 ? index : -1;
}

/** Removes the cue at `index` of sound.cues. @returns {boolean} */
export function deleteCue(sound, index) {
  if (index < 0 || index >= sound.cues.length) return false;
  const cues = sound.cues.filter((_, i) => i !== index);
  rebuildControlEvents(sound, cues, sound.loopPoint);
  return true;
}

/**
 * Replaces the cue at `index` (move it, change its value or type).
 * @returns {number} the cue's index afterwards (cues stay sorted by time), or -1
 */
export function setCue(sound, index, cue) {
  if (index < 0 || index >= sound.cues.length) return -1;
  const cues = sound.cues.map((c, i) => (i === index ? cue : c));
  rebuildControlEvents(sound, cues, sound.loopPoint);
  return findCue(sound, cue, 0);
}

/** Moves the cue at `index` to another tick. @returns {number} its new index */
export function moveCue(sound, index, tick) {
  if (index < 0 || index >= sound.cues.length) return -1;
  return setCue(sound, index, { ...sound.cues[index], tick });
}

/** The value the editor suggests for the next new cue: 10 more than the last one. */
export function nextCueValue(sound) {
  if (!sound.cues.length) return 0;
  return Math.min(126, sound.cues[sound.cues.length - 1].value + 10);
}

// ---- tempo -----------------------------------------------------------------------------------

/**
 * Changes the playback tempo (bpm) of a MIDI import. Resources always play at 60 ticks per second,
 * so this is only possible until the sound has been written once (sound.canSetTempo).
 */
export function setTempo(sound, tempo) {
  if (!sound.canSetTempo) throw new Error('The tempo can only be changed for imported MIDI files');
  const value = Math.max(1, Math.min(0xffff, Math.round(tempo)));
  if (value === sound.tempo) return false;
  sound.tempo = value;
  return true;
}

export function isNativeTiming(sound) {
  return sound.tempo === STANDARD_TEMPO && sound.division === SCI_PPQN;
}

// ---- digital sample --------------------------------------------------------------------------

/**
 * Attaches a digital sample (8-bit unsigned mono PCM) to the sound, replacing any existing one.
 * For SCI1 the sample's channel is switched on for `devices` (default: all standard devices).
 * @param {{ frequency: number, data: Uint8Array }} sample
 */
export function setDigitalSample(sound, sample, devices = defaultDigitalDevices) {
  if (!sample || !sample.data || !sample.data.length) throw new Error('The digital sample is empty');
  if (sample.data.length > 0xffff - 64) throw new Error('The digital sample is too long for a sound resource (64K limit)');
  const previous = sound.digital;
  sound.digital = { frequency: sample.frequency, data: sample.data };
  if (sound.format === SoundFormat.SCI1) {
    sound.digital.priority = previous?.priority ?? 0;
    if (previous?.fileOrder !== undefined) sound.digital.fileOrder = previous.fileOrder;
    if (previous?.padBefore) sound.digital.padBefore = previous.padBefore;
    if (!sound.tracks.some((t) => t.hasDigital)) {
      for (const device of devices) setChannelOn(sound, device, sound.channels.length, true);
    }
  } else {
    if (previous?.sci0Header) sound.digital.sci0Header = previous.sci0Header;
    for (const track of sound.tracks) track.hasDigital = true;
  }
  return true;
}

export function removeDigitalSample(sound) {
  if (!sound.digital) return false;
  sound.digital = null;
  for (const track of sound.tracks) track.hasDigital = false;
  if (sound.digitalFlag === 2) sound.digitalFlag = 0;
  return true;
}

/**
 * The playable part of the sound's digital sample.
 * @returns {{ frequency: number, samples: Uint8Array }|null} samples are 8-bit unsigned PCM
 */
export function getDigitalSample(sound) {
  const d = sound.digital;
  if (!d || !d.data || !d.data.length) return null;
  let samples = d.data;
  if (sound.format === SoundFormat.SCI1 && d.sizeField !== undefined && d.dataSize === d.data.length) {
    const start = Math.min(d.start ?? 0, samples.length);
    const end = d.end > start ? Math.min(d.end, samples.length) : samples.length;
    samples = samples.subarray(start, end);
  }
  return { frequency: d.frequency, samples };
}
