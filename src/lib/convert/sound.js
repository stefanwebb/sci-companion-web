// Sound and digital audio converters, registered with ./registry.js (see its header for the shapes):
//   sound (4)   export mid (default; --device, --markers), wav (the embedded digital sample), json
//               import mid (--devices, --tempo), json
//   audio (13)  export wav (default)
//   sync (14)   export txt (default; "tick<TAB>cel" lines, the sync editor's format), json
//               import txt, json
//   map (16)    json (read-only: maps are rebuilt from the audio volumes by the `audio` commands)

import { registerExporter, registerImporter, registerModelCodec, ResourceType } from './registry.js';
import { SoundFormat } from '../core/version.js';
import { readSound, writeSound, getDevices, getDeviceName, DeviceType } from '../resources/sound.js';
import { defaultImportDevices, setChannelOn, setTempo, getDigitalSample } from '../resources/sound-ops.js';
import { importMidi, exportMidi } from '../audio/midi-file.js';
import { encodeWav } from '../audio/wav.js';
import { readAudio } from '../resources/audio.js';
import { getAudioClip, readAudioMap, detectAudioTraits, MAIN_AUDIO_MAP } from '../resources/audio-map.js';
import { readSync, writeSync, syncToText, syncFromText } from '../resources/sync.js';

// ---- devices -----------------------------------------------------------------------------------

/** Short names for devices, per sound layout. */
const DEVICE_ALIASES = {
  sci0: { mt32: 0x01, roland: 0x01, fb01: 0x02, yamaha: 0x02, adlib: 0x04, casio: 0x08, tandy: 0x10, pcspeaker: 0x20, speaker: 0x20, amiga: 0x40, mac: 0x40, gm: 0x80 },
  sci0early: { adlib: 0x01, mt32: 0x01, roland: 0x01, tandy: 0x02, pcjr: 0x02, pcspeaker: 0x04, speaker: 0x04 },
  sci1: { adlib: 0x00, sb: 0x00, soundblaster: 0x00, gm: 0x07, gameblaster: 0x09, mt32: 0x0c, roland: 0x0c, pcspeaker: 0x12, speaker: 0x12, tandy: 0x13, ps1: 0x13, amiga: 0x06, mac: 0x06 },
};

function aliasesFor(sound) {
  if (sound.format === SoundFormat.SCI1) return DEVICE_ALIASES.sci1;
  return sound.sci0Early ? DEVICE_ALIASES.sci0early : DEVICE_ALIASES.sci0;
}

/** The short name of a device for this sound (gm, mt32, adlib…), or its hex number when it has none. */
export function deviceAlias(type, sound) {
  const found = Object.entries(aliasesFor(sound)).find(([, t]) => t === type);
  return found ? found[0] : `0x${type.toString(16).padStart(2, '0')}`;
}

/** "gm = General MIDI ($80), mt32 = …": the device names a sound accepts, for messages and help. */
export function describeDeviceChoices(sound) {
  const aliases = aliasesFor(sound);
  return getDevices(sound).map((d) => {
    const names = Object.entries(aliases).filter(([, t]) => t === d.type).map(([n]) => n);
    return `${names.length ? `${names[0]} = ` : ''}${d.name}`;
  }).join(', ');
}

/**
 * Parses a device given on the command line for a particular sound: a short name (gm, mt32, adlib,
 * pcspeaker, tandy, amiga, …, depending on the sound's layout) or its number (7, 0x07, $07).
 * @returns {number} the DeviceType value
 */
export function parseDevice(text, sound) {
  const s = String(text).trim().toLowerCase();
  let type = aliasesFor(sound)[s.replace(/[\s_-]/g, '')];
  if (type === undefined) {
    const m = /^(?:0x|\$)([0-9a-f]+)$/.exec(s);
    if (m) type = parseInt(m[1], 16);
    else if (/^\d+$/.test(s)) type = Number(s);
  }
  if (type === undefined || !getDevices(sound).some((d) => d.type === type)) {
    throw new Error(`Unknown device "${text}" for this ${sound.format === SoundFormat.SCI1 ? 'SCI1' : 'SCI0'} sound. Devices: ${describeDeviceChoices(sound)}`);
  }
  return type;
}

/** Parses a comma separated device list ("gm,mt32,adlib"). */
export function parseDeviceList(text, sound) {
  return String(text).split(/[,\s]+/).filter(Boolean).map((d) => parseDevice(d, sound));
}

// ---- sound -------------------------------------------------------------------------------------

/** Reads a sound resource. */
export function readSoundResource(game, blob) {
  return readSound(blob.data, game.version);
}

/**
 * Imports a Standard MIDI file over (or as) a sound resource, as the sound editor does: the sound keeps
 * the existing resource's layout, priority and digital sample (on the devices that had it).
 * @param {object} game
 * @param {Uint8Array} bytes the .mid file
 * @param {{ existing?: object|null, devices?: number[]|string, tempo?: number }} [options]
 *   devices: devices to enable (SCI1; default AdLib, General MIDI and MT-32), as DeviceType values or a
 *   comma separated list of names; tempo: play at this bpm instead of the file's tempo
 * @returns {object} the Sound model (not yet written)
 */
export function importMidiSound(game, bytes, { existing = null, devices, tempo } = {}) {
  let current = null;
  if (existing) {
    try { current = readSound(existing.data, game.version); } catch { current = null; }
  }
  const format = current?.format ?? (game.version.SoundFormat === SoundFormat.SCI1 ? SoundFormat.SCI1 : SoundFormat.SCI0);
  const probe = { format, sci0Early: !!current?.sci0Early };
  let deviceList = defaultImportDevices(format);
  if (typeof devices === 'string' && devices.trim()) deviceList = parseDeviceList(devices, probe);
  else if (Array.isArray(devices) && devices.length) deviceList = devices;
  const sound = importMidi(bytes, { ...game.version, SoundFormat: format }, { devices: deviceList });
  if (current?.sci0Early) {
    // Early SCI0 only has three play flags.
    sound.sci0Early = true;
    sound.tracks = sound.tracks.filter((t) => t.type <= 4);
  }
  if (current && current.priority !== null && current.priority !== undefined) sound.priority = current.priority;
  if (current?.digital) {
    // The digital sample is not part of the music: keep it, on the devices that had it.
    sound.digital = current.digital;
    if (current.format === SoundFormat.SCI1) {
      const known = new Set(getDevices(sound).map((d) => d.type));
      for (const track of current.tracks) {
        if (!track.hasDigital) continue;
        if (known.has(track.type)) setChannelOn(sound, track.type, sound.channels.length, true);
        // A track for a device this editor doesn't know (some games have them): keep it for the sample.
        else if (!sound.tracks.some((t) => t.type === track.type)) sound.tracks.push({ type: track.type, channelIds: [], hasDigital: true });
      }
    } else {
      for (const track of sound.tracks) track.hasDigital = true;
    }
  }
  if (tempo !== undefined && tempo !== null) setTempo(sound, tempo);
  return sound;
}

registerModelCodec(ResourceType.Sound, {
  read: (bytes, version) => readSound(bytes, version),
  write: (model, version) => writeSound(model, version),
});

registerExporter({
  types: [ResourceType.Sound],
  format: 'mid',
  extension: 'mid',
  description: 'Standard MIDI file of the channels one device plays (as the sound editor\'s Export MIDI)',
  isDefault: true,
  options: {
    device: { type: 'string', description: 'Device whose channels to export: gm, mt32, adlib, pcspeaker, tandy, amiga… or a number (default: General MIDI, else MT-32, else AdLib)' },
    markers: { type: 'boolean', description: 'Write cues and the loop point as MIDI cue point markers ("loop", "n", "+n") instead of raw channel 16 events' },
  },
  async run(game, blob, options) {
    const sound = readSoundResource(game, blob);
    const device = options.device !== undefined && options.device !== null ? parseDevice(options.device, sound) : undefined;
    return [{ bytes: exportMidi(sound, { device, markers: !!options.markers }) }];
  },
});

registerExporter({
  types: [ResourceType.Sound],
  format: 'wav',
  extension: 'wav',
  description: 'The sound\'s embedded digital sample as a WAV file (sounds that have one)',
  available: (game, blob) => {
    try { return !!getDigitalSample(readSoundResource(game, blob)); } catch { return false; }
  },
  async run(game, blob) {
    const sample = getDigitalSample(readSoundResource(game, blob));
    if (!sample) throw new Error(`Sound ${blob.number} has no digital sample`);
    return [{ bytes: encodeWav({ frequency: sample.frequency, bitsPerSample: 8, stereo: false, samples: sample.samples }) }];
  },
});

registerImporter({
  types: [ResourceType.Sound],
  format: 'mid',
  extensions: ['mid', 'midi'],
  description: 'Standard MIDI file (format 0 or 1). Replacing a sound keeps its digital sample and priority',
  options: {
    devices: { type: 'string', description: 'SCI1: comma separated devices to enable, e.g. gm,mt32,adlib (default: AdLib, General MIDI, MT-32; SCI0 sounds play on every device)' },
    tempo: { type: 'number', description: 'Tempo in bpm to play the MIDI file at (default: the file\'s own)' },
  },
  detect: (name, bytes) => bytes.length >= 4 && bytes[0] === 0x4d && bytes[1] === 0x54 && bytes[2] === 0x68 && bytes[3] === 0x64,
  async run(game, { type, number, files, existing }, options) {
    return files.map((file) => {
      const sound = importMidiSound(game, file.bytes, { existing, devices: options.devices, tempo: options.tempo });
      return { type, number, bytes: writeSound(sound, game.version) };
    });
  },
});

// ---- audio (type 13) ---------------------------------------------------------------------------

registerExporter({
  types: [ResourceType.Audio],
  format: 'wav',
  extension: 'wav',
  description: 'The audio clip as a PCM WAV file',
  isDefault: true,
  async run(game, blob) {
    const audio = readAudio(getAudioClip(game, { volume: null, number: blob.number }), game.version);
    return [{ bytes: encodeWav(audio) }];
  },
});

// ---- sync (type 14) ----------------------------------------------------------------------------

registerModelCodec(ResourceType.Sync, {
  read: (bytes, version) => readSync(bytes, version),
  write: (model, version) => writeSync(model, version),
});

registerExporter({
  types: [ResourceType.Sync],
  format: 'txt',
  extension: 'txt',
  description: 'Lip-sync entries as "tick<TAB>cel" lines (Sierra\'s raw lip-sync data, if any, is not included: use json)',
  isDefault: true,
  async run(game, blob) {
    return [{ bytes: syncToText(readSync(blob.data, game.version)) }];
  },
});

registerImporter({
  types: [ResourceType.Sync],
  format: 'txt',
  extensions: ['txt'],
  description: 'Whitespace separated numbers, alternately tick and cel',
  async run(game, { type, number, files }) {
    return files.map((file) => {
      const text = typeof file.bytes === 'string' ? file.bytes : new TextDecoder().decode(file.bytes);
      return { type, number, bytes: writeSync(syncFromText(text), game.version) };
    });
  },
});

// ---- audio maps (type 16) ----------------------------------------------------------------------

registerModelCodec(ResourceType.AudioMap, {
  read: (bytes, version, context = {}) => {
    const mainMapNumber = context.game ? detectAudioTraits(context.game).AudioMapResourceNumber : (version?.AudioMapResourceNumber ?? MAIN_AUDIO_MAP);
    return readAudioMap(bytes, version, context.number ?? MAIN_AUDIO_MAP, { mainMapNumber });
  },
  write: () => {
    throw new Error('Audio maps are read-only here: they are rebuilt from the audio volumes when clips change (use "audio add", "audio replace" and "audio delete")');
  },
});

export { DeviceType, getDeviceName };
