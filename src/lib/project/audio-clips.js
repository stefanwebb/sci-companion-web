// Digital audio clips of a game, addressed by a short text notation (used by the CLI's `audio` commands),
// plus the WAV <-> clip conversions the audio browser performs. Pure logic on top of resources/audio-map.js.
//
// Clip notation:
//   42             sound effect / music clip 42 of the main audio map (resource.sfx, or resource.aud)
//   110:2,1,0,1    speech clip of message resource 110: noun 2, verb 1, condition 0, sequence 1
//   2,1,0,1@110    the same, noun,verb,cond,seq@room order
//   @03A0201.001   the same, as Sierra's base-36 file name (see formatBase36Name)
//   audio:42       loose Audio resource 42 (a 42.aud patch file / type 13 resource; read-only here)
// File names written by clipFileName() parse back too: sfx.042.wav, speech.110.2-1-0-1.wav, audio.042.wav.

import { ResourceMapFormat } from '../core/version.js';
import {
  listAudio, getAudioClip, detectAudioTraits, putAudioClip, removeAudioClip, parseBase36Name, formatBase36Name,
} from '../resources/audio-map.js';
import { readAudio, writeAudioClip, getAudioDuration, AudioFlags } from '../resources/audio.js';
import { readSync } from '../resources/sync.js';
import { importWav, encodeWav, decodeWav, isWav, MAX_SIERRA_SAMPLE_RATE } from '../audio/wav.js';

/** @typedef {{ kind: 'sfx'|'speech'|'resource', number: number, base36: { noun: number, verb: number, cond: number, seq: number }|null }} ClipRef */

const pad3 = (n) => String(n).padStart(3, '0');

function tuple(parts) {
  const [noun, verb, cond, seq] = parts.map(Number);
  for (const [label, v, max] of [['noun', noun, 255], ['verb', verb, 255], ['condition', cond, 255], ['sequence', seq, 63]]) {
    if (!Number.isInteger(v) || v < 0 || v > max) throw new Error(`Speech clip ${label} must be a whole number from 0 to ${max}`);
  }
  if (seq < 1) throw new Error('Speech clip sequence numbers start at 1');
  return { noun, verb, cond, seq };
}

/**
 * Parses a clip reference (see the notation at the top of this file).
 * @param {string} text
 * @returns {ClipRef}
 * @throws with a message listing the accepted forms
 */
export function parseClipRef(text) {
  let s = String(text).trim();
  // Accept our own export file names (with or without a folder).
  s = s.replace(/^.*[\\/]/, '');
  let m = /^(sfx|audio)\.(\d+)(?:\.wav)?$/i.exec(s);
  if (m) return { kind: m[1].toLowerCase() === 'sfx' ? 'sfx' : 'resource', number: Number(m[2]), base36: null };
  m = /^speech\.(\d+)\.(\d+)-(\d+)-(\d+)-(\d+)(?:\.wav)?$/i.exec(s);
  if (m) return { kind: 'speech', number: Number(m[1]), base36: tuple(m.slice(2, 6)) };
  if (/^\d+$/.test(s)) return { kind: 'sfx', number: Number(s), base36: null };
  m = /^audio:(\d+)$/i.exec(s);
  if (m) return { kind: 'resource', number: Number(m[1]), base36: null };
  m = /^(\d+):(\d+),(\d+),(\d+),(\d+)$/.exec(s);
  if (m) return { kind: 'speech', number: Number(m[1]), base36: tuple(m.slice(2, 6)) };
  m = /^(\d+),(\d+),(\d+),(\d+)@(\d+)$/.exec(s);
  if (m) return { kind: 'speech', number: Number(m[5]), base36: tuple(m.slice(1, 5)) };
  const sierra = parseBase36Name(s.replace(/\.wav$/i, ''));
  if (sierra && sierra.kind === 'audio') return { kind: 'speech', number: sierra.number, base36: sierra.base36 };
  throw new Error(`Can't understand the audio clip "${text}". Use 42 (sound effect), 110:2,1,0,1 (speech: room:noun,verb,cond,seq), 2,1,0,1@110, a Sierra name like @03A0201.001, or audio:42 (Audio resource)`);
}

/** The canonical notation of a clip (an element of listAudio() or a ClipRef). */
export function formatClipRef(clip) {
  const b = clip.base36;
  if (b) return `${clip.number}:${b.noun},${b.verb},${b.cond},${b.seq}`;
  if (clip.kind === 'resource' || clip.volume === null) return `audio:${clip.number}`;
  return String(clip.number);
}

/** The file name a clip is exported to: sfx.042.wav, speech.110.2-1-0-1.wav or audio.042.wav. */
export function clipFileName(clip, extension = 'wav') {
  const b = clip.base36;
  if (b) return `speech.${pad3(clip.number)}.${b.noun}-${b.verb}-${b.cond}-${b.seq}.${extension}`;
  if (clip.kind === 'resource' || clip.volume === null) return `audio.${pad3(clip.number)}.${extension}`;
  return `sfx.${pad3(clip.number)}.${extension}`;
}

const sameTuple = (a, b) => a.noun === b.noun && a.verb === b.verb && a.cond === b.cond && a.seq === b.seq;

/** Whether a listAudio() entry is the clip a ClipRef names. */
export function clipMatches(entry, ref) {
  if (entry.number !== ref.number) return false;
  if (ref.kind === 'speech') return !!entry.base36 && sameTuple(entry.base36, ref.base36);
  if (ref.kind === 'resource') return entry.volume === null;
  return !entry.base36 && entry.volume !== null;
}

/**
 * Format details from a clip's header, without decoding the samples.
 * @returns {{ format: string, frequency: number, bits: number, duration: number }}
 */
export function describeClip(bytes, syncSize = 0) {
  const body = bytes.subarray(syncSize);
  if (isWav(body)) {
    const wav = decodeWav(body);
    return { format: wav.sourceFormat === 2 ? 'WAV (ADPCM)' : 'WAV', frequency: wav.frequency, bits: wav.bitsPerSample, duration: getAudioDuration(wav) };
  }
  if (body.length >= 13 && body[2] === 0x53 && body[3] === 0x4f && body[4] === 0x4c) {
    const headerSize = body[1];
    const frequency = body[6] | (body[7] << 8);
    const flags = body[8];
    const dataSize = headerSize >= 11 ? (body[9] | (body[10] << 8) | (body[11] << 16) | (body[12] << 24)) >>> 0 : body.length - 2 - headerSize;
    const sixteen = !!(flags & AudioFlags.SixteenBit);
    const compressed = !!(flags & AudioFlags.DPCM);
    const channels = flags & AudioFlags.Stereo ? 2 : 1;
    const samples = compressed ? (sixteen ? dataSize : dataSize * 2) : (sixteen ? dataSize / 2 : dataSize);
    return { format: compressed ? 'SOL (DPCM)' : 'SOL', frequency, bits: sixteen ? 16 : 8, duration: samples / channels / Math.max(1, frequency) };
  }
  return { format: 'raw', frequency: 11025, bits: 8, duration: body.length / 11025 };
}

/**
 * Every clip with its notation and format details.
 * @returns {Array<object>} listAudio() entries plus { kind, clip, sierraName, format, frequency, bits, duration, syncEntries, error? }
 */
export function listClips(game) {
  return listAudio(game).map((entry) => {
    const kind = entry.base36 ? 'speech' : entry.volume === null ? 'resource' : 'sfx';
    const out = { ...entry, kind, clip: formatClipRef(entry), sierraName: entry.base36 ? formatBase36Name(entry.number, entry.base36) : null };
    try {
      const bytes = getAudioClip(game, entry);
      Object.assign(out, describeClip(bytes, entry.syncSize));
      out.syncEntries = entry.syncSize ? readSync(bytes.subarray(0, entry.syncSize), game.version, { marker: true }).entries.length : 0;
    } catch (e) {
      out.error = e.message;
    }
    return out;
  });
}

/** Finds the listAudio() entry a reference names, or null. */
export function findClip(game, ref) {
  const r = typeof ref === 'string' ? parseClipRef(ref) : ref;
  return listAudio(game).find((e) => clipMatches(e, r)) ?? null;
}

/** Version traits including what the audio volumes actually look like (WAV or SOL clips). */
export function audioVersion(game) {
  return { ...game.version, ...detectAudioTraits(game) };
}

/** Whether clips can be added to this game (it has audio volumes, or is an SCI1.1 game that could). */
export function canAddAudio(game) {
  return game.version.MapFormat >= ResourceMapFormat.SCI11 || detectAudioTraits(game).AudioVolumeName !== 0;
}

/**
 * Decodes a clip.
 * @param {object} entry an element of listAudio()
 * @returns {object} Audio model (see resources/audio.js), lip-sync data in `sync`
 */
export function readClip(game, entry) {
  return readAudio(getAudioClip(game, entry), audioVersion(game), { syncSize: entry.syncSize });
}

/** A clip as a WAV file. */
export function clipToWav(game, entry) {
  return encodeWav(readClip(game, entry));
}

/**
 * Encodes a WAV file as a clip for this game's audio volumes, as the audio browser does: resampled to at
 * most 22050 Hz, stored uncompressed as SOL (or WAV in games whose volumes hold WAV files). When it
 * replaces a clip, that clip's lip-sync data and header flavour are kept.
 * @param {Uint8Array} wavBytes
 * @param {{ replacing?: object|null }} [options] the listAudio() entry being replaced
 * @returns {{ bytes: Uint8Array, syncSize: number, audio: object, messages: string[] }}
 */
export function wavToClip(game, wavBytes, { replacing = null } = {}) {
  const { audio: picked, messages } = importWav(wavBytes, { maxSampleRate: MAX_SIERRA_SAMPLE_RATE });
  const version = audioVersion(game);
  const format = version.AudioIsWav ? 'wav' : 'sol';
  let audio;
  if (replacing) {
    const old = readAudio(getAudioClip(game, replacing), version, { syncSize: replacing.syncSize });
    audio = { ...picked, format, headerSize: old?.headerSize || 11, sync: old?.sync ?? null };
  } else {
    audio = { ...picked, format, sync: null };
  }
  const { bytes, syncSize } = writeAudioClip(audio, version);
  return { bytes, syncSize, audio, messages };
}

/**
 * Adds a clip from a WAV file (refuses to overwrite an existing one), then flushes the maps.
 * @param {ClipRef} ref a 'sfx' or 'speech' reference
 */
export function addClipFromWav(game, ref, wavBytes) {
  if (ref.kind === 'resource') throw new Error('Clips are added to the audio volumes: give a sound effect number or a speech tuple, not audio:N');
  if (!canAddAudio(game)) throw new Error('This game does not use audio volumes (digital audio needs an SCI1.1 game)');
  if (findClip(game, ref)) throw new Error(`Audio clip ${formatClipRef(ref)} already exists: replace it instead`);
  const clip = wavToClip(game, wavBytes);
  putAudioClip(game, { number: ref.number, base36: ref.base36 }, clip.bytes, { syncSize: clip.syncSize });
  game.flush();
  return clip;
}

/** Replaces an existing clip's audio with a WAV file (keeping its lip-sync data), then flushes the maps. */
export function replaceClipFromWav(game, ref, wavBytes) {
  const entry = findClip(game, ref);
  if (!entry) throw new Error(`There is no audio clip ${formatClipRef(ref)}`);
  if (entry.volume === null) throw new Error(`audio:${entry.number} is an Audio resource, not a clip in an audio volume: use "import" to replace it`);
  const clip = wavToClip(game, wavBytes, { replacing: entry });
  putAudioClip(game, { number: entry.number, base36: entry.base36 }, clip.bytes, { syncSize: clip.syncSize });
  game.flush();
  return clip;
}

/** Removes a clip (and its lip-sync data) from the audio volumes, then flushes the maps. */
export function deleteClip(game, ref) {
  const entry = findClip(game, ref);
  if (!entry) throw new Error(`There is no audio clip ${formatClipRef(ref)}`);
  if (entry.volume === null) throw new Error(`audio:${entry.number} is an Audio resource: delete it with "delete audio:${entry.number}"`);
  removeAudioClip(game, { number: entry.number, base36: entry.base36 });
  game.flush();
  return entry;
}

/** The first free sound effect number (from 1), as the audio browser suggests. */
export function nextFreeClipNumber(game) {
  const used = new Set(listAudio(game).filter((e) => !e.base36).map((e) => e.number));
  let n = 1;
  while (used.has(n)) n++;
  return n;
}
