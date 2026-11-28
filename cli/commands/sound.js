// Sound and digital audio commands: inspect and edit sound resources (sound-ops.js), and manage the
// digital audio clips in resource.aud / resource.sfx (audio-map.js via src/lib/project/audio-clips.js).
// MIDI / WAV / lip-sync / JSON conversion of whole resources goes through `extract` / `import`
// (src/lib/convert/sound.js).

import { basename } from 'node:path';
import { defineCommand } from '../registry.js';
import { parseSingle, isTypeName } from '../selectors.js';
import { writeOutput, readInput } from '../game-io.js';
import { CliError, UsageError } from '../errors.js';
import { ResourceType } from '../../src/lib/core/resource-types.js';
import { SoundFormat } from '../../src/lib/core/version.js';
import {
  readSound, writeSound, getDevices, getTrack, getDeviceChannelIds, ticksPerSecond, formatSoundLength,
  validateSound, isNoteOn, CONTROL_CHANNEL,
} from '../../src/lib/resources/sound.js';
import {
  setChannelOn, setAllChannelsOn, removeChannel, setChannelProperties, setChannelVolume, setChannelPan,
  setChannelInstrument, getChannelSettings, setLoopPoint, addCue, deleteCue, setCue, nextCueValue,
  setDigitalSample, removeDigitalSample, getDigitalSample, defaultDigitalDevices, MAX_SCI1_SAMPLE_RATE,
} from '../../src/lib/resources/sound-ops.js';
import { importWav } from '../../src/lib/audio/wav.js';
import { parseDevice, parseDeviceList, deviceAlias, describeDeviceChoices } from '../../src/lib/convert/sound.js';
import {
  parseClipRef, formatClipRef, clipFileName, listClips, findClip, clipToWav, addClipFromWav, replaceClipFromWav,
  deleteClip, nextFreeClipNumber, canAddAudio,
} from '../../src/lib/project/audio-clips.js';

function table(rows, columns) {
  const widths = columns.map((c) => Math.max(c.title.length, ...rows.map((r) => String(r[c.key] ?? '').length)));
  const line = (cells) => cells.map((cell, i) => (columns[i].align === 'right' ? String(cell).padStart(widths[i]) : String(cell).padEnd(widths[i]))).join('  ').trimEnd();
  return [line(columns.map((c) => c.title)), line(widths.map((w) => '-'.repeat(w))), ...rows.map((r) => line(columns.map((c) => r[c.key] ?? '')))].join('\n');
}

const hex = (n) => `$${n.toString(16).padStart(2, '0')}`;
const round = (n, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;

// ---- sound resources -----------------------------------------------------------------------------

function loadSound(game, selector) {
  if (!selector) throw new UsageError('Say which sound, e.g. sound:10');
  // A bare number or name means a sound: "10" = sound:10, "Theme" = sound:Theme.
  const bare = !selector.includes(':') && !/\./.test(selector) && (/^\d+$/.test(selector) || !isTypeName(selector));
  const ref = parseSingle(game, bare ? `sound:${selector}` : selector);
  if (ref.type !== ResourceType.Sound) throw new UsageError(`${selector} is not a sound resource`);
  const blob = game.get(ref.type, ref.number);
  if (!blob) throw new CliError(`sound ${ref.number} doesn't exist`, { code: 'not-found' });
  let sound;
  try {
    sound = readSound(blob.data, game.version);
  } catch (e) {
    throw new CliError(`Can't read sound ${ref.number}: ${e.message}`, { code: 'bad-resource' });
  }
  return { number: ref.number, sound };
}

function saveSound(game, number, sound) {
  game.put(ResourceType.Sound, number, writeSound(sound, game.version));
  return validateSound(sound);
}

function formatName(sound) {
  if (sound.format === SoundFormat.SCI1) return 'SCI1';
  return sound.sci0Early ? 'SCI0 (early)' : 'SCI0';
}

/** Ticks from "120" (ticks) or "2.5s" (seconds). */
function parseTicks(text, sound, what = 'time') {
  const s = String(text).trim().toLowerCase();
  let m = /^(\d+(?:\.\d+)?)s$/.exec(s);
  if (m) return Math.round(Number(m[1]) * ticksPerSecond(sound));
  m = /^\d+$/.exec(s);
  if (m) return Number(s);
  throw new UsageError(`The ${what} must be a number of ticks (60 per second), or seconds like 2.5s; not "${text}"`);
}

function describeSound(game, number, sound) {
  const tps = ticksPerSecond(sound);
  const channels = sound.channels.map((c) => {
    const settings = getChannelSettings(sound, c.id);
    return {
      id: c.id,
      channel: c.number + 1,
      control: c.number === CONTROL_CHANNEL,
      program: settings.program,
      volume: settings.volume,
      pan: settings.pan,
      ...(sound.format === SoundFormat.SCI1 ? { voices: c.poly, priority: c.priority } : { flags: c.flags }),
      events: c.events.length,
      notes: c.events.filter(isNoteOn).length,
      devices: getDevices(sound).filter((d) => getTrack(sound, d.type)?.channelIds.includes(c.id)).map((d) => deviceAlias(d.type, sound)),
    };
  });
  const devices = getDevices(sound).map((d) => {
    const track = getTrack(sound, d.type);
    return {
      device: deviceAlias(d.type, sound),
      type: d.type,
      name: d.name,
      channels: track ? [...track.channelIds] : [],
      played: getDeviceChannelIds(sound, d.type),
      digital: !!track?.hasDigital,
    };
  });
  const sample = getDigitalSample(sound);
  return {
    resource: `sound:${number}`,
    name: game.getResourceName(ResourceType.Sound, number),
    format: formatName(sound),
    priority: sound.priority,
    tempo: sound.tempo,
    ticksPerSecond: tps,
    totalTicks: sound.totalTicks,
    seconds: round(sound.totalTicks / tps),
    length: formatSoundLength(sound),
    loopPoint: sound.loopPoint,
    cues: sound.cues.map((c, index) => ({ index, tick: c.tick, seconds: round(c.tick / tps), value: c.value, cumulative: !!c.cumulative })),
    channels,
    devices,
    digital: sample ? {
      frequency: sample.frequency,
      samples: sample.samples.length,
      seconds: round(sample.samples.length / Math.max(1, sample.frequency)),
      devices: devices.filter((d) => d.digital).map((d) => d.device),
    } : null,
    warnings: validateSound(sound),
  };
}

function soundText(info) {
  const lines = [
    `${info.resource}${info.name ? ` (${info.name})` : ''}: ${info.format} sound, ${info.length} (${info.totalTicks} ticks at ${info.ticksPerSecond}/s)${info.priority !== null && info.priority !== undefined ? `, priority ${info.priority}` : ''}`,
    `Loop point: ${info.loopPoint === null ? 'none' : `tick ${info.loopPoint}`}`,
    `Cues: ${info.cues.length ? info.cues.map((c) => `#${c.index} tick ${c.tick} ${c.cumulative ? '+' : '='}${c.value}`).join(', ') : 'none'}`,
    '',
    'Devices (channel ids each device plays):',
    ...info.devices.map((d) => `  ${d.device.padEnd(12)} ${d.name.padEnd(28)} ${d.channels.length ? d.channels.join(' ') : '-'}${d.digital ? ' +digital' : ''}`),
    '',
  ];
  if (info.channels.length) {
    lines.push(table(info.channels.map((c) => ({
      ...c,
      program: c.control ? 'control' : (c.program ?? ''),
      volume: c.volume ?? '',
      pan: c.pan ?? '',
      extra: c.voices !== undefined ? `${c.voices}/${c.priority}` : hex(c.flags ?? 0),
      devices: c.devices.join(','),
    })), [
      { key: 'id', title: 'Id', align: 'right' }, { key: 'channel', title: 'Ch', align: 'right' },
      { key: 'program', title: 'Program', align: 'right' }, { key: 'volume', title: 'Vol', align: 'right' }, { key: 'pan', title: 'Pan', align: 'right' },
      { key: 'extra', title: info.format === 'SCI1' ? 'Voices/Prio' : 'Flags' },
      { key: 'notes', title: 'Notes', align: 'right' }, { key: 'events', title: 'Events', align: 'right' }, { key: 'devices', title: 'Devices' }]));
  } else {
    lines.push('No channels.');
  }
  if (info.digital) lines.push('', `Digital sample: ${info.digital.frequency} Hz, 8-bit, ${info.digital.seconds} s (${info.digital.samples} bytes)${info.digital.devices.length ? `, on for ${info.digital.devices.join(', ')}` : ', not played by any device'}`);
  if (info.warnings.length) lines.push('', 'Warnings:', ...info.warnings.map((w) => `  ${w}`));
  return lines.join('\n');
}

function changed(game, number, sound, message) {
  const warnings = saveSound(game, number, sound);
  const info = describeSound(game, number, sound);
  return { data: { ...info, message }, text: [message, ...warnings.map((w) => `warning: ${w}`)].join('\n') };
}

const SOUND_ARG = { name: 'SELECTOR', description: 'The sound: sound:10, 10, or sound:Name' };

defineCommand({
  name: 'sound info',
  group: 'Sound',
  summary: 'Show a sound\'s format, devices and their channels, length, cues, loop point and digital sample',
  usage: 'sound info SELECTOR',
  description: `Channel ids (the "Id" column) address channels in the other sound commands. Device names: gm, mt32,
adlib, pcspeaker, tandy, amiga… (which exist depends on the sound's format), or a device number such as 0x0c.`,
  args: [SOUND_ARG],
  game: 'read',
  examples: ['sound info sound:10', 'sound info 10 --json'],
  async run({ game, args }) {
    const { number, sound } = loadSound(game, args[0]);
    const info = describeSound(game, number, sound);
    return { data: info, text: soundText(info) };
  },
});

defineCommand({
  name: 'sound set-loop',
  group: 'Sound',
  summary: 'Set (or clear) a sound\'s loop point',
  usage: 'sound set-loop SELECTOR TIME|none',
  description: 'TIME is in ticks (60 per second) or seconds with an "s" suffix (e.g. 2.5s). "none" removes the loop point.',
  args: [SOUND_ARG, { name: 'TIME', description: 'Tick, seconds (2.5s) or none' }],
  game: 'write',
  examples: ['sound set-loop sound:10 240', 'sound set-loop 10 4s', 'sound set-loop 10 none'],
  async run({ game, args }) {
    const { number, sound } = loadSound(game, args[0]);
    if (args[1] === undefined) throw new UsageError('Give the loop point (ticks, or seconds like 2.5s) or "none"');
    const tick = /^(none|off|clear)$/i.test(args[1]) ? null : parseTicks(args[1], sound, 'loop point');
    setLoopPoint(sound, tick);
    return changed(game, number, sound, tick === null ? `Removed the loop point of sound ${number}.` : `Sound ${number} now loops at tick ${tick}.`);
  },
});

defineCommand({
  name: 'sound cue add',
  group: 'Sound',
  summary: 'Add a cue point to a sound',
  usage: 'sound cue add SELECTOR --tick TIME [--value N] [--cumulative]',
  description: `A cue sets the sound object's signal to VALUE (0-126) when the music reaches TIME; a cumulative cue adds
VALUE to it instead. The default value is 10 more than the last cue's.`,
  args: [SOUND_ARG],
  options: {
    tick: { type: 'string', description: 'When: ticks (60 per second) or seconds like 2.5s', default: '0' },
    value: { type: 'number', description: 'Cue value (0-126)' },
    cumulative: { type: 'boolean', description: 'Add the value to the signal instead of setting it' },
  },
  game: 'write',
  examples: ['sound cue add sound:10 --tick 120 --value 5', 'sound cue add 10 --tick 3s'],
  async run({ game, args, opts }) {
    const { number, sound } = loadSound(game, args[0]);
    const cue = { tick: parseTicks(opts.tick, sound, 'cue time'), value: opts.value ?? nextCueValue(sound), cumulative: !!opts.cumulative };
    if (!Number.isInteger(cue.value) || cue.value < 0 || cue.value > 126) throw new UsageError('The cue value must be a whole number from 0 to 126');
    const index = addCue(sound, cue);
    return changed(game, number, sound, `Added cue #${index} (${cue.cumulative ? '+' : '='}${cue.value} at tick ${cue.tick}) to sound ${number}.`);
  },
});

defineCommand({
  name: 'sound cue set',
  group: 'Sound',
  summary: 'Move a cue point or change its value',
  usage: 'sound cue set SELECTOR INDEX [--tick TIME] [--value N] [--cumulative|--no-cumulative]',
  args: [SOUND_ARG, { name: 'INDEX', description: 'The cue\'s index (see "sound info")' }],
  options: {
    tick: { type: 'string', description: 'New time: ticks or seconds like 2.5s' },
    value: { type: 'number', description: 'New value (0-126)' },
    cumulative: { type: 'boolean', description: 'Make the cue cumulative (--no-cumulative: not)' },
  },
  game: 'write',
  examples: ['sound cue set sound:10 1 --tick 300'],
  async run({ game, args, opts }) {
    const { number, sound } = loadSound(game, args[0]);
    const index = Number(args[1]);
    if (!Number.isInteger(index) || !sound.cues[index]) throw new UsageError(`Sound ${number} has no cue #${args[1]} (it has ${sound.cues.length})`);
    const old = sound.cues[index];
    const cue = {
      tick: opts.tick !== undefined ? parseTicks(opts.tick, sound, 'cue time') : old.tick,
      value: opts.value ?? old.value,
      cumulative: opts.cumulative ?? !!old.cumulative,
    };
    const at = setCue(sound, index, cue);
    return changed(game, number, sound, `Cue #${index} of sound ${number} is now #${at}: ${cue.cumulative ? '+' : '='}${cue.value} at tick ${cue.tick}.`);
  },
});

defineCommand({
  name: 'sound cue delete',
  group: 'Sound',
  summary: 'Delete cue points from a sound',
  usage: 'sound cue delete SELECTOR INDEX...',
  args: [SOUND_ARG, { name: 'INDEX', description: 'Cue indexes (see "sound info")' }],
  game: 'write',
  examples: ['sound cue delete sound:10 2'],
  async run({ game, args }) {
    const { number, sound } = loadSound(game, args[0]);
    const indexes = args.slice(1).map(Number);
    if (!indexes.length) throw new UsageError('Give the index of the cue to delete (see "sound info")');
    for (const i of indexes) if (!Number.isInteger(i) || !sound.cues[i]) throw new UsageError(`Sound ${number} has no cue #${i} (it has ${sound.cues.length})`);
    // Highest first, so the other indexes stay valid.
    for (const i of [...new Set(indexes)].sort((a, b) => b - a)) deleteCue(sound, i);
    return changed(game, number, sound, `Deleted cue${indexes.length === 1 ? '' : 's'} ${indexes.map((i) => `#${i}`).join(', ')} of sound ${number}.`);
  },
});

/** Channel ids from "0 3 5", "all" or "digital". */
function parseChannels(sound, list) {
  if (!list.length) throw new UsageError('Give channel ids (see "sound info"), "all" or "digital"');
  const out = [];
  for (const item of list.flatMap((s) => s.split(','))) {
    if (/^all$/i.test(item)) out.push(...sound.channels.map((c) => c.id));
    else if (/^digital$/i.test(item)) {
      if (!sound.digital) throw new UsageError('This sound has no digital sample');
      out.push(sound.channels.length);
    } else {
      const id = Number(item);
      if (!Number.isInteger(id) || !sound.channels[id]) throw new UsageError(`No channel with id ${item} (ids are 0-${sound.channels.length - 1}; see "sound info")`);
      out.push(id);
    }
  }
  return [...new Set(out)];
}

for (const on of [true, false]) {
  defineCommand({
    name: `sound channel ${on ? 'on' : 'off'}`,
    group: 'Sound',
    summary: `Turn channels ${on ? 'on' : 'off'} for a playback device`,
    usage: `sound channel ${on ? 'on' : 'off'} SELECTOR CHANNEL... --device DEVICE`,
    description: `CHANNEL is a channel id from "sound info", "all", or "digital" (the digital sample, SCI1).
A device plays at most one channel per MIDI channel number, so turning on a second channel with the same number
is refused (and reported).`,
    args: [SOUND_ARG, { name: 'CHANNEL', description: 'Channel ids, all, or digital' }],
    options: {
      device: { type: 'string', alias: 'd', description: 'Playback device: gm, mt32, adlib, pcspeaker, tandy… or a number' },
    },
    game: 'write',
    examples: [`sound channel ${on ? 'on' : 'off'} sound:10 2 3 --device gm`, `sound channel ${on ? 'on' : 'off'} 10 all -d adlib`],
    async run({ game, args, opts }) {
      const { number, sound } = loadSound(game, args[0]);
      if (!opts.device) throw new UsageError(`Say which device with --device (${describeDeviceChoices(sound)})`);
      let device;
      try { device = parseDevice(opts.device, sound); } catch (e) { throw new UsageError(e.message); }
      const items = args.slice(1);
      const ids = parseChannels(sound, items);
      const refused = [];
      if (items.length === 1 && /^all$/i.test(items[0])) {
        setAllChannelsOn(sound, device, on);
      } else {
        for (const id of ids) {
          const done = setChannelOn(sound, device, id, on);
          if (!done && on && id < sound.channels.length && !getTrack(sound, device)?.channelIds.includes(id)) refused.push(id);
        }
      }
      const result = changed(game, number, sound, `Channel${ids.length === 1 ? '' : 's'} ${ids.map((id) => (id === sound.channels.length ? 'digital' : id)).join(', ')} ${on ? 'on' : 'off'} for ${deviceAlias(device, sound)} in sound ${number}.`);
      if (refused.length) {
        result.data.refused = refused;
        result.text += `\nNot turned on (the device already plays another channel with the same number, or it is the control channel): ${refused.join(', ')}`;
      }
      return result;
    },
  });
}

defineCommand({
  name: 'sound channel set',
  group: 'Sound',
  summary: 'Change a channel\'s initial instrument, volume and pan, or its header properties',
  usage: 'sound channel set SELECTOR CHANNEL [--program N] [--volume N] [--pan N] [--voices N] [--priority N] [--flags N] [--midi-channel N]',
  args: [SOUND_ARG, { name: 'CHANNEL', description: 'Channel id (see "sound info")' }],
  options: {
    program: { type: 'number', description: 'Initial instrument (program change 0-127)' },
    volume: { type: 'number', description: 'Initial volume (0-127)' },
    pan: { type: 'number', description: 'Initial pan (0-127, 64 = centre)' },
    voices: { type: 'number', description: 'SCI1: voices the channel asks for (0-15)' },
    priority: { type: 'number', description: 'SCI1: channel priority (0-15, 0 = most important)' },
    flags: { type: 'number', description: 'SCI0: the channel\'s device play flags byte' },
    'midi-channel': { type: 'number', description: 'Move the channel to another MIDI channel (1-16)' },
  },
  game: 'write',
  examples: ['sound channel set sound:10 2 --program 40 --volume 100', 'sound channel set 10 0 --voices 4'],
  async run({ game, args, opts }) {
    const { number, sound } = loadSound(game, args[0]);
    const [id] = parseChannels(sound, args.slice(1, 2));
    if (id >= sound.channels.length) throw new UsageError('The digital channel has no settings');
    const byte = (v, name, max = 127) => {
      if (!Number.isInteger(v) || v < 0 || v > max) throw new UsageError(`--${name} must be a whole number from 0 to ${max}`);
      return v;
    };
    const done = [];
    if (opts.program !== undefined) { setChannelInstrument(sound, id, byte(opts.program, 'program')); done.push(`program ${opts.program}`); }
    if (opts.volume !== undefined) { setChannelVolume(sound, id, byte(opts.volume, 'volume')); done.push(`volume ${opts.volume}`); }
    if (opts.pan !== undefined) { setChannelPan(sound, id, byte(opts.pan, 'pan')); done.push(`pan ${opts.pan}`); }
    const props = {};
    if (opts.voices !== undefined) props.poly = byte(opts.voices, 'voices', 15);
    if (opts.priority !== undefined) props.priority = byte(opts.priority, 'priority', 15);
    if (opts.flags !== undefined) props.flags = byte(opts.flags, 'flags', 255);
    if (opts.midiChannel !== undefined) {
      if (!Number.isInteger(opts.midiChannel) || opts.midiChannel < 1 || opts.midiChannel > 16) throw new UsageError('--midi-channel must be from 1 to 16');
      props.number = opts.midiChannel - 1;
    }
    if (Object.keys(props).length) {
      try { setChannelProperties(sound, id, props); } catch (e) { throw new CliError(e.message); }
      done.push(...Object.entries(props).map(([k, v]) => `${k === 'poly' ? 'voices' : k === 'number' ? 'MIDI channel' : k} ${k === 'number' ? v + 1 : v}`));
    }
    if (!done.length) throw new UsageError('Nothing to change: give --program, --volume, --pan, --voices, --priority, --flags or --midi-channel');
    return changed(game, number, sound, `Channel ${id} of sound ${number}: ${done.join(', ')}.`);
  },
});

defineCommand({
  name: 'sound channel delete',
  group: 'Sound',
  summary: 'Delete a channel (and its notes) from a sound',
  usage: 'sound channel delete SELECTOR CHANNEL',
  description: 'The ids of the channels after it go down by one.',
  args: [SOUND_ARG, { name: 'CHANNEL', description: 'Channel id (see "sound info")' }],
  game: 'write',
  examples: ['sound channel delete sound:10 4'],
  async run({ game, args }) {
    const { number, sound } = loadSound(game, args[0]);
    const [id] = parseChannels(sound, args.slice(1, 2));
    if (id >= sound.channels.length) throw new UsageError('Use "sound sample remove" to remove the digital sample');
    removeChannel(sound, id);
    return changed(game, number, sound, `Deleted channel ${id} of sound ${number}.`);
  },
});

defineCommand({
  name: 'sound sample import',
  group: 'Sound',
  summary: 'Set an SCI1 sound\'s embedded digital sample from a WAV file',
  usage: 'sound sample import SELECTOR FILE.wav [--devices LIST]',
  description: `The sample is reduced to 8-bit mono at up to 11025 Hz (as the sound editor does). It replaces any existing
sample; a sound that had none gets the digital channel switched on for every device, or for --devices.
(Export the sample with "extract sound:N --format wav".)`,
  args: [SOUND_ARG, { name: 'FILE', description: 'A .wav file' }],
  options: {
    devices: { type: 'string', description: 'Comma separated devices that play the sample (default: all)' },
  },
  game: 'write',
  examples: ['sound sample import sound:10 door.wav'],
  async run({ game, args, opts, log }) {
    const { number, sound } = loadSound(game, args[0]);
    if (!args[1]) throw new UsageError('Give the .wav file');
    if (sound.format !== SoundFormat.SCI1) throw new CliError('Digital samples can only be added to SCI1 sound resources', { code: 'unsupported' });
    let result;
    try {
      result = importWav(await readInput(args[1]), { maxSampleRate: MAX_SCI1_SAMPLE_RATE, limitTo8Bit: true });
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw new CliError(`Can't import ${args[1]}: ${e.message}`, { code: 'bad-input' });
    }
    for (const message of result.messages) log(`${basename(args[1])}: ${message}`);
    let devices = defaultDigitalDevices;
    if (opts.devices) {
      try { devices = parseDeviceList(opts.devices, sound); } catch (e) { throw new UsageError(e.message); }
    }
    try {
      setDigitalSample(sound, { frequency: result.audio.frequency, data: result.audio.samples }, devices);
    } catch (e) {
      throw new CliError(e.message);
    }
    return changed(game, number, sound, `Sound ${number} now has a ${result.audio.frequency} Hz digital sample (${result.audio.samples.length} bytes) from ${basename(args[1])}.`);
  },
});

defineCommand({
  name: 'sound sample remove',
  group: 'Sound',
  summary: 'Remove a sound\'s embedded digital sample',
  usage: 'sound sample remove SELECTOR',
  args: [SOUND_ARG],
  game: 'write',
  examples: ['sound sample remove sound:10'],
  async run({ game, args }) {
    const { number, sound } = loadSound(game, args[0]);
    if (!removeDigitalSample(sound)) throw new CliError(`Sound ${number} has no digital sample`, { code: 'not-found' });
    return changed(game, number, sound, `Removed the digital sample of sound ${number}.`);
  },
});

// ---- digital audio clips -------------------------------------------------------------------------

const CLIP_NOTATION = `Clips are addressed as:
  42             sound effect 42 (main audio map: resource.sfx, or resource.aud)
  110:2,1,0,1    speech for message 110: noun 2, verb 1, condition 0, sequence 1
  2,1,0,1@110    the same; also Sierra's base-36 file name, e.g. @03A0201.001
  audio:42       a loose Audio resource (42.aud patch file); extract only
Exported file names (sfx.042.wav, speech.110.2-1-0-1.wav, audio.042.wav) are accepted as well.`;

function parseClip(text) {
  try {
    return parseClipRef(text);
  } catch (e) {
    throw new UsageError(e.message);
  }
}

function clipRow(c) {
  return {
    clip: c.clip,
    kind: c.kind,
    number: c.number,
    noun: c.base36?.noun ?? null,
    verb: c.base36?.verb ?? null,
    cond: c.base36?.cond ?? null,
    seq: c.base36?.seq ?? null,
    sierraName: c.sierraName,
    volume: c.volume ?? 'patch',
    format: c.format ?? null,
    rate: c.frequency ?? null,
    bits: c.bits ?? null,
    seconds: c.duration === undefined ? null : round(c.duration),
    lipSync: c.hasSync,
    syncEntries: c.syncEntries ?? 0,
    size: c.size,
    ...(c.error ? { error: c.error } : {}),
  };
}

defineCommand({
  name: 'audio list',
  group: 'Audio',
  summary: 'List the digital audio clips (sound effects, speech, Audio resources)',
  usage: 'audio list [--speech|--sfx]',
  description: CLIP_NOTATION,
  options: {
    speech: { type: 'boolean', description: 'Only speech clips' },
    sfx: { type: 'boolean', description: 'Only sound effects (and Audio resources)' },
  },
  game: 'read',
  examples: ['audio list', 'audio list --speech --json'],
  async run({ game, opts }) {
    let clips = listClips(game);
    if (opts.speech) clips = clips.filter((c) => c.kind === 'speech');
    if (opts.sfx) clips = clips.filter((c) => c.kind !== 'speech');
    const rows = clips.map(clipRow);
    const text = rows.length
      ? table(rows.map((r) => ({ ...r, sierraName: r.sierraName ?? '', seconds: r.seconds ?? '?', rate: r.rate ?? '?', bits: r.bits ?? '?', lipSync: r.lipSync ? `yes (${r.syncEntries})` : '' })), [
        { key: 'clip', title: 'Clip' }, { key: 'kind', title: 'Kind' }, { key: 'sierraName', title: 'Sierra name' }, { key: 'volume', title: 'Volume' },
        { key: 'format', title: 'Format' }, { key: 'rate', title: 'Rate', align: 'right' }, { key: 'bits', title: 'Bits', align: 'right' },
        { key: 'seconds', title: 'Seconds', align: 'right' }, { key: 'lipSync', title: 'Lip-sync' }, { key: 'size', title: 'Size', align: 'right' }])
      : 'This game has no digital audio clips.';
    return { data: rows, text };
  },
});

defineCommand({
  name: 'audio extract',
  group: 'Audio',
  summary: 'Save audio clips as WAV files',
  usage: 'audio extract [CLIP...] [--out DIR] [--speech|--sfx]',
  description: `${CLIP_NOTATION}
With no CLIP, every clip is extracted. Files are named sfx.042.wav, speech.110.2-1-0-1.wav or audio.042.wav.`,
  args: [{ name: 'CLIP', description: 'Clips to extract (default: all)' }],
  options: {
    out: { type: 'string', alias: 'o', description: 'Output folder', default: '.' },
    speech: { type: 'boolean', description: 'Only speech clips' },
    sfx: { type: 'boolean', description: 'Only sound effects (and Audio resources)' },
  },
  game: 'read',
  examples: ['audio extract --out wav', 'audio extract 1 110:2,1,0,1 --out wav'],
  async run({ game, args, opts, log }) {
    let entries;
    if (args.length) {
      entries = args.map((a) => {
        const entry = findClip(game, parseClip(a));
        if (!entry) throw new CliError(`There is no audio clip ${a} (see "audio list")`, { code: 'not-found' });
        return entry;
      });
    } else {
      entries = listClips(game);
      if (opts.speech) entries = entries.filter((c) => c.base36);
      if (opts.sfx) entries = entries.filter((c) => !c.base36);
    }
    const files = [];
    const failed = [];
    for (const entry of entries) {
      const clip = formatClipRef(entry);
      try {
        const path = await writeOutput(opts.out, clipFileName(entry), clipToWav(game, entry));
        files.push({ clip, path });
      } catch (e) {
        failed.push({ clip, error: e.message });
        log(`error: ${clip}: ${e.message}`);
      }
    }
    const text = [
      ...files.map((f) => `${f.clip.padEnd(14)} → ${f.path}`),
      failed.length ? `\n${failed.length} clip${failed.length === 1 ? '' : 's'} failed:\n${failed.map((f) => `  ${f.clip}: ${f.error}`).join('\n')}` : '',
    ].join('\n').trim();
    return { ok: failed.length === 0, data: { files, failed }, text: text || 'No clips to extract.' };
  },
});

defineCommand({
  name: 'audio add',
  group: 'Audio',
  summary: 'Add a WAV file to the game\'s audio volumes as a new clip',
  usage: 'audio add FILE.wav [--as CLIP | --number N]',
  description: `${CLIP_NOTATION}
The target is --as CLIP (a sound effect number or a speech tuple), --number N (sound effect N), else the clip the
file name names (sfx.042.wav, speech.110.2-1-0-1.wav), else the first free sound effect number. The WAV is resampled
to at most 22050 Hz and stored uncompressed. Existing clips are not overwritten: use "audio replace".`,
  args: [{ name: 'FILE', description: 'A .wav file' }],
  options: {
    as: { type: 'string', description: 'The new clip, e.g. 42 or 110:2,1,0,1' },
    number: { type: 'number', description: 'Sound effect number' },
  },
  game: 'write',
  examples: ['audio add door.wav --number 42', 'audio add line.wav --as 110:2,1,0,1', 'audio add speech.110.2-1-0-1.wav'],
  async run({ game, args, opts, log }) {
    if (!args[0]) throw new UsageError('Give the .wav file to add');
    let ref;
    if (opts.as) ref = parseClip(opts.as);
    else if (opts.number !== undefined) ref = parseClip(String(opts.number));
    else {
      try { ref = parseClipRef(basename(args[0])); } catch { ref = { kind: 'sfx', number: nextFreeClipNumber(game), base36: null }; }
    }
    if (!canAddAudio(game)) throw new CliError('This game does not use audio volumes (digital audio needs an SCI1.1 game)', { code: 'unsupported' });
    if (findClip(game, ref)) throw new CliError(`Audio clip ${formatClipRef(ref)} already exists. Use "audio replace ${formatClipRef(ref)} ${args[0]}" to replace it.`, { code: 'exists' });
    let clip;
    try {
      clip = addClipFromWav(game, ref, await readInput(args[0]));
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw new CliError(`Can't add ${args[0]}: ${e.message}`);
    }
    for (const message of clip.messages) log(`${basename(args[0])}: ${message}`);
    const id = formatClipRef(ref);
    return {
      data: { clip: id, kind: ref.kind, from: args[0], size: clip.bytes.length, rate: clip.audio.frequency, bits: clip.audio.bitsPerSample },
      text: `Added ${args[0]} as audio clip ${id} (${clip.audio.frequency} Hz, ${clip.audio.bitsPerSample}-bit, ${clip.bytes.length} bytes).`,
    };
  },
});

defineCommand({
  name: 'audio replace',
  group: 'Audio',
  summary: 'Replace an audio clip with a WAV file (keeping its lip-sync data)',
  usage: 'audio replace CLIP FILE.wav',
  description: CLIP_NOTATION,
  args: [{ name: 'CLIP', description: 'The clip to replace' }, { name: 'FILE', description: 'A .wav file' }],
  game: 'write',
  examples: ['audio replace 42 door.wav', 'audio replace 110:2,1,0,1 line.wav'],
  async run({ game, args, log }) {
    if (args.length < 2) throw new UsageError('Give the clip and the .wav file, e.g. "audio replace 42 door.wav"');
    const ref = parseClip(args[0]);
    if (!findClip(game, ref)) throw new CliError(`There is no audio clip ${args[0]} (see "audio list"); use "audio add" for a new one`, { code: 'not-found' });
    let clip;
    try {
      clip = replaceClipFromWav(game, ref, await readInput(args[1]));
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw new CliError(`Can't replace ${args[0]}: ${e.message}`);
    }
    for (const message of clip.messages) log(`${basename(args[1])}: ${message}`);
    const id = formatClipRef(ref);
    return {
      data: { clip: id, from: args[1], size: clip.bytes.length, rate: clip.audio.frequency, bits: clip.audio.bitsPerSample, lipSync: clip.syncSize > 0 },
      text: `Replaced audio clip ${id} with ${args[1]} (${clip.audio.frequency} Hz, ${clip.bytes.length} bytes${clip.syncSize ? ', lip-sync data kept' : ''}).`,
    };
  },
});

defineCommand({
  name: 'audio delete',
  group: 'Audio',
  summary: 'Remove audio clips (and their lip-sync data) from the audio volumes',
  usage: 'audio delete CLIP...',
  description: CLIP_NOTATION,
  args: [{ name: 'CLIP', description: 'Clips to remove' }],
  game: 'write',
  examples: ['audio delete 42', 'audio delete 110:2,1,0,1'],
  async run({ game, args }) {
    if (!args.length) throw new UsageError('Give the clips to delete (see "audio list")');
    const refs = args.map(parseClip);
    for (const [i, ref] of refs.entries()) {
      if (!findClip(game, ref)) throw new CliError(`There is no audio clip ${args[i]} (see "audio list")`, { code: 'not-found' });
    }
    const deleted = [];
    for (const ref of refs) {
      try {
        deleteClip(game, ref);
      } catch (e) {
        throw new CliError(e.message);
      }
      deleted.push(formatClipRef(ref));
    }
    return { data: { deleted }, text: `Deleted audio clip${deleted.length === 1 ? '' : 's'} ${deleted.join(', ')}.` };
  },
});
