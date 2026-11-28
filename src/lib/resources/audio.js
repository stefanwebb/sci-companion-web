// Digital audio resources (speech and sound effects), cf. SCICompanion Resources/Audio.cpp.
//
// A clip, as stored in resource.aud / resource.sfx or in an audio patch file, is
//   [optional lip-sync data]  0x8D  headerSize  "SOL\0"  rate:u16  flags:u8  [dataSize:u32]  ...  sample data
// (headerSize counts the bytes after itself: 7, 11 or 12). Late games store RIFF WAVE files instead, and
// SCI1 CD games raw 8-bit samples.
//
// Model:
//   Audio {
//     format         'sol' | 'wav' | 'raw'
//     frequency      samples per second
//     bitsPerSample  8 | 16
//     signed         false for 8-bit (unsigned bytes), true for 16-bit
//     stereo         samples are interleaved L R when true (never the case in SCI0-SCI1.1 games)
//     compressed     the clip was stored DPCM compressed (writeAudio compresses again when set)
//     flags          the SOL flag byte as read (AudioFlags)
//     headerSize     SOL header size as read
//     samples        Uint8Array (8-bit unsigned) or Int16Array (16-bit signed): decoded PCM
//     sync           null | Sync (see sync.js) when the clip carries lip-sync data
//     isClipped      some sample sits at the minimum / maximum value
//   }

import { ByteReader, ByteWriter } from '../core/stream.js';
import { ResourceType } from '../core/resource-types.js';
import { decodeWav, encodeWav, isWav, samplesToFloat, floatToInt16 } from '../audio/wav.js';
import { readSync, writeSync, SYNC_MARKER } from './sync.js';

export const AudioFlags = Object.freeze({
  None: 0x00,
  DPCM: 0x01,
  Unknown: 0x02,
  SixteenBit: 0x04,
  Signed: 0x08,
  /** SCI32 only. */
  Stereo: 0x10,
});

/** First byte of a clip: the Audio resource type with the "patch" bit set. */
export const AUDIO_MARKER = 0x80 | ResourceType.Audio;
/** Sample rate of header-less SCI1 audio. */
export const RAW_AUDIO_RATE = 11025;
export const SCI_TICKS_PER_SECOND = 60;

const TABLE_DPCM16 = Uint16Array.of(
  0x0000, 0x0008, 0x0010, 0x0020, 0x0030, 0x0040, 0x0050, 0x0060, 0x0070, 0x0080,
  0x0090, 0x00a0, 0x00b0, 0x00c0, 0x00d0, 0x00e0, 0x00f0, 0x0100, 0x0110, 0x0120,
  0x0130, 0x0140, 0x0150, 0x0160, 0x0170, 0x0180, 0x0190, 0x01a0, 0x01b0, 0x01c0,
  0x01d0, 0x01e0, 0x01f0, 0x0200, 0x0208, 0x0210, 0x0218, 0x0220, 0x0228, 0x0230,
  0x0238, 0x0240, 0x0248, 0x0250, 0x0258, 0x0260, 0x0268, 0x0270, 0x0278, 0x0280,
  0x0288, 0x0290, 0x0298, 0x02a0, 0x02a8, 0x02b0, 0x02b8, 0x02c0, 0x02c8, 0x02d0,
  0x02d8, 0x02e0, 0x02e8, 0x02f0, 0x02f8, 0x0300, 0x0308, 0x0310, 0x0318, 0x0320,
  0x0328, 0x0330, 0x0338, 0x0340, 0x0348, 0x0350, 0x0358, 0x0360, 0x0368, 0x0370,
  0x0378, 0x0380, 0x0388, 0x0390, 0x0398, 0x03a0, 0x03a8, 0x03b0, 0x03b8, 0x03c0,
  0x03c8, 0x03d0, 0x03d8, 0x03e0, 0x03e8, 0x03f0, 0x03f8, 0x0400, 0x0440, 0x0480,
  0x04c0, 0x0500, 0x0540, 0x0580, 0x05c0, 0x0600, 0x0640, 0x0680, 0x06c0, 0x0700,
  0x0740, 0x0780, 0x07c0, 0x0800, 0x0900, 0x0a00, 0x0b00, 0x0c00, 0x0d00, 0x0e00,
  0x0f00, 0x1000, 0x1400, 0x1800, 0x1c00, 0x2000, 0x3000, 0x4000,
);
const TABLE_DPCM8 = Uint8Array.of(0, 1, 2, 3, 6, 10, 15, 21);

const clip16 = (v) => (v > 32767 ? 32767 : v < -32768 ? -32768 : v);
const clip8 = (v) => (v > 255 ? 255 : v < 0 ? 0 : v);

// ---- DPCM ------------------------------------------------------------------------------------

/** One input byte per 16-bit sample. Stereo data alternates left / right, each with its own predictor. */
export function decodeDPCM16(input, stereo = false) {
  const out = new Int16Array(input.length);
  const s = [0, 0];
  for (let i = 0; i < input.length; i++) {
    const ch = stereo ? i & 1 : 0;
    const b = input[i];
    s[ch] = clip16(b & 0x80 ? s[ch] - TABLE_DPCM16[b & 0x7f] : s[ch] + TABLE_DPCM16[b]);
    out[i] = s[ch];
  }
  return out;
}

const dpcm8Step = (s, nibble) => clip8(nibble & 8 ? s - TABLE_DPCM8[7 - (nibble & 7)] : s + TABLE_DPCM8[nibble & 7]);

/** One input byte (two nibbles, high first) per two 8-bit samples. */
export function decodeDPCM8(input) {
  const out = new Uint8Array(input.length * 2);
  let s = 0x80;
  for (let i = 0; i < input.length; i++) {
    const b = input[i];
    s = dpcm8Step(s, b >> 4);
    out[i * 2] = s;
    s = dpcm8Step(s, b & 0x0f);
    out[i * 2 + 1] = s;
  }
  return out;
}

/** Greedy DPCM16 encoder: picks, per sample, the delta that lands closest to the target. */
export function encodeDPCM16(samples, stereo = false) {
  const out = new Uint8Array(samples.length);
  const s = [0, 0];
  for (let i = 0; i < samples.length; i++) {
    const ch = stereo ? i & 1 : 0;
    const diff = samples[i] - s[ch];
    const magnitude = Math.abs(diff);
    // Binary search the (ascending) table for the closest step.
    let lo = 0;
    let hi = 127;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (TABLE_DPCM16[mid] < magnitude) lo = mid + 1; else hi = mid;
    }
    // Candidates: the steps just below and at/above the wanted change. Results are clamped by the
    // decoder, so compare what each candidate actually produces.
    const apply = (k) => clip16(diff < 0 ? s[ch] - TABLE_DPCM16[k] : s[ch] + TABLE_DPCM16[k]);
    let best = lo;
    if (lo > 0 && Math.abs(apply(lo - 1) - samples[i]) <= Math.abs(apply(lo) - samples[i])) best = lo - 1;
    const code = diff < 0 && best !== 0 ? best | 0x80 : best;
    s[ch] = apply(best);
    out[i] = code;
  }
  return out;
}

/** Greedy DPCM8 encoder (an odd trailing sample is repeated to fill the last byte). */
export function encodeDPCM8(samples) {
  const out = new Uint8Array((samples.length + 1) >> 1);
  let s = 0x80;
  const pick = (target) => {
    let best = 0;
    let bestError = Infinity;
    for (let nibble = 0; nibble < 16; nibble++) {
      const error = Math.abs(dpcm8Step(s, nibble) - target);
      if (error < bestError) { bestError = error; best = nibble; }
    }
    s = dpcm8Step(s, best);
    return best;
  };
  for (let i = 0; i < out.length; i++) {
    const high = pick(samples[i * 2]);
    const low = pick(samples[Math.min(i * 2 + 1, samples.length - 1)]);
    out[i] = (high << 4) | low;
  }
  return out;
}

// ---- helpers ---------------------------------------------------------------------------------

export function createAudio({ frequency = 22050, bitsPerSample = 8, samples, stereo = false } = {}) {
  const bits = bitsPerSample === 16 ? 16 : 8;
  return {
    format: 'sol',
    frequency,
    bitsPerSample: bits,
    signed: bits === 16,
    stereo,
    compressed: false,
    flags: bits === 16 ? AudioFlags.SixteenBit | AudioFlags.Signed : AudioFlags.None,
    headerSize: 11,
    samples: samples ?? (bits === 16 ? new Int16Array(0) : new Uint8Array(0)),
    sync: null,
    isClipped: false,
  };
}

export function getFrameCount(audio) { return audio.stereo ? audio.samples.length >> 1 : audio.samples.length; }
/** Length in seconds. */
export function getAudioDuration(audio) { return getFrameCount(audio) / Math.max(1, audio.frequency); }
/** Length in SCI ticks (1/60 s), as used for lip-sync data. */
export function getAudioLengthInTicks(audio) { return Math.floor((SCI_TICKS_PER_SECOND * getFrameCount(audio)) / Math.max(1, audio.frequency)); }
export function formatAudioLength(audio) {
  const seconds = Math.round(getAudioDuration(audio));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Whether any sample hits the minimum or maximum value (shown as a warning in the audio editor). */
export function scanForClipped(audio) {
  const s = audio.samples;
  const [min, max] = audio.bitsPerSample === 16 ? [-32768, 32767] : [0, 255];
  for (let i = 0; i < s.length; i++) if (s[i] === min || s[i] === max) return true;
  return false;
}

/**
 * Where the audio header starts in a clip that may begin with lip-sync data.
 * @returns {number} the size of the leading lip-sync block (0 when the clip starts with audio)
 */
export function findSyncSize(bytes) {
  if (bytes.length < 2 || bytes[0] !== SYNC_MARKER) return 0;
  for (let i = 2; i + 6 <= bytes.length; i++) {
    if (bytes[i] === AUDIO_MARKER && bytes[i + 2] === 0x53 && bytes[i + 3] === 0x4f && bytes[i + 4] === 0x4c && bytes[i + 5] === 0) return i;
    if (bytes[i] === 0x52 && bytes[i + 1] === 0x49 && bytes[i + 2] === 0x46 && bytes[i + 3] === 0x46) return i;
  }
  return 0;
}

/**
 * Size in bytes of the clip that starts at `offset` in an audio volume (lip-sync data included).
 * @param {{ syncSize?: number, isWav?: boolean }} [options]
 */
export function getAudioClipSize(volume, offset, { syncSize = 0 } = {}) {
  const p = offset + syncSize;
  if (p + 8 > volume.length) return Math.max(0, volume.length - offset);
  if (volume[p] === 0x52 && volume[p + 1] === 0x49 && volume[p + 2] === 0x46 && volume[p + 3] === 0x46) {
    const size = (volume[p + 4] | (volume[p + 5] << 8) | (volume[p + 6] << 16) | (volume[p + 7] << 24)) >>> 0;
    return Math.min(volume.length - offset, syncSize + size + 8);
  }
  const headerSize = volume[p + 1];
  if ((volume[p] & 0x7f) !== ResourceType.Audio || headerSize < 7 || p + 2 + headerSize > volume.length) {
    return Math.max(0, volume.length - offset);
  }
  if (headerSize < 11) return volume.length - offset; // no size field: runs to the end of the data
  const size = (volume[p + 9] | (volume[p + 10] << 8) | (volume[p + 11] << 16) | (volume[p + 12] << 24)) >>> 0;
  return Math.min(volume.length - offset, syncSize + 2 + headerSize + size);
}

// ---- codec -----------------------------------------------------------------------------------

/**
 * Decodes an audio clip.
 * @param {Uint8Array} bytes a clip as returned by getAudioClip() or an Audio resource's payload:
 *   SOL (with or without the leading 0x8D type/header-size bytes), RIFF WAVE, or raw 8-bit samples.
 * @param {object} [version] SCI version traits (unused for SOL / WAV data; raw data is 11025 Hz)
 * @param {{ syncSize?: number }} [options] size of the lip-sync block in front of the audio, when
 *   known from the audio map (found by scanning otherwise)
 * @returns {object} Audio model
 */
export function readAudio(bytes, version, options = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const syncSize = Math.min(options.syncSize ?? findSyncSize(data), data.length);
  let sync = null;
  if (syncSize > 0) sync = readSync(data.subarray(0, syncSize), version, { marker: true });
  const body = data.subarray(syncSize);

  let audio;
  if (isWav(body)) {
    const { sourceFormat, sourceBits, sourceChannels, byteLength, ...wav } = decodeWav(body);
    audio = { ...wav, flags: wav.bitsPerSample === 16 ? AudioFlags.SixteenBit | AudioFlags.Signed : 0, headerSize: 0 };
  } else {
    let p = -1;
    if (body.length >= 6 && (body[0] & 0x7f) === ResourceType.Audio && body[2] === 0x53 && body[3] === 0x4f && body[4] === 0x4c && body[5] === 0) p = 0;
    else if (body.length >= 4 && body[0] === 0x53 && body[1] === 0x4f && body[2] === 0x4c && body[3] === 0) p = -2; // header bytes stripped
    if (p !== -1) {
      const headerSize = p === 0 ? body[1] : 11;
      const r = new ByteReader(body, p + 6);
      if (r.remaining < 3) throw new Error('Corrupt audio resource (truncated SOL header)');
      const frequency = r.u16();
      const flags = r.u8();
      const dataStart = Math.min(body.length, p + 2 + headerSize);
      let size = body.length - dataStart;
      if (headerSize >= 11 && r.remaining >= 4) size = Math.min(size, r.u32());
      const payload = body.subarray(dataStart, dataStart + size);
      const sixteen = !!(flags & AudioFlags.SixteenBit);
      const stereo = !!(flags & AudioFlags.Stereo);
      const compressed = !!(flags & AudioFlags.DPCM);
      let samples;
      if (compressed) samples = sixteen ? decodeDPCM16(payload, stereo) : decodeDPCM8(payload);
      else if (sixteen) {
        samples = new Int16Array(payload.length >> 1);
        for (let i = 0; i < samples.length; i++) {
          const v = payload[i * 2] | (payload[i * 2 + 1] << 8);
          samples[i] = v > 32767 ? v - 65536 : v;
        }
      } else if (flags & AudioFlags.Signed) { // 8-bit signed: normalise to unsigned
        samples = new Uint8Array(payload.length);
        for (let i = 0; i < payload.length; i++) samples[i] = payload[i] ^ 0x80;
      } else {
        samples = payload.slice();
      }
      audio = { format: 'sol', frequency, bitsPerSample: sixteen ? 16 : 8, signed: sixteen, stereo, compressed, flags, headerSize, samples };
    } else {
      audio = { format: 'raw', frequency: RAW_AUDIO_RATE, bitsPerSample: 8, signed: false, stereo: false, compressed: false, flags: 0, headerSize: 0, samples: body.slice() };
    }
  }
  audio.sync = sync;
  audio.isClipped = scanForClipped(audio);
  return audio;
}

/**
 * Encodes the audio part of a clip (no lip-sync data; see writeAudioClip).
 * SOL by default: an 11 byte header and PCM, or DPCM when `audio.compressed` is set. Games whose
 * audio volumes hold WAV files (`version.AudioIsWav`) and models read from WAV get a WAV file.
 * @param {object} audio
 * @param {object} [version]
 * @param {{ format?: 'sol'|'wav'|'raw' }} [options]
 * @returns {Uint8Array}
 */
export function writeAudio(audio, version, options = {}) {
  const format = options.format ?? (audio.format === 'wav' || audio.format === 'raw' ? audio.format : (version?.AudioIsWav ? 'wav' : 'sol'));
  if (format === 'wav') return encodeWav(audio);
  const sixteen = audio.bitsPerSample === 16;
  if (format === 'raw') {
    if (sixteen || audio.stereo) throw new Error('Raw audio resources must be 8-bit mono');
    return audio.samples.slice();
  }
  let flags = (audio.flags ?? 0) & AudioFlags.Unknown;
  if (sixteen) flags |= AudioFlags.SixteenBit | AudioFlags.Signed;
  if (audio.stereo) flags |= AudioFlags.Stereo;
  if (audio.compressed) flags |= AudioFlags.DPCM;
  let payload;
  if (audio.compressed) payload = sixteen ? encodeDPCM16(audio.samples, audio.stereo) : encodeDPCM8(audio.samples);
  else if (sixteen) {
    payload = new Uint8Array(audio.samples.length * 2);
    for (let i = 0; i < audio.samples.length; i++) {
      payload[i * 2] = audio.samples[i] & 0xff;
      payload[i * 2 + 1] = (audio.samples[i] >> 8) & 0xff;
    }
  } else payload = audio.samples;
  // Header sizes differ between games (11 in KQ6 / SQ5, 12 in later ones); keep what was read.
  const headerSize = audio.headerSize === 12 ? 12 : 11;
  const w = new ByteWriter(payload.length + headerSize + 2);
  w.u8(AUDIO_MARKER).u8(headerSize).string('SOL').u8(0).u16(audio.frequency).u8(flags).u32(payload.length);
  if (headerSize === 12) w.u8(0);
  w.bytes(payload);
  return w.toUint8Array();
}

/**
 * Encodes a complete clip for an audio volume: lip-sync data (if `audio.sync`) followed by the audio.
 * @returns {{ bytes: Uint8Array, syncSize: number }} syncSize is what the audio map entry must record
 */
export function writeAudioClip(audio, version, options = {}) {
  const body = writeAudio(audio, version, options);
  if (!audio.sync || (!audio.sync.entries.length && !audio.sync.rawData?.length)) return { bytes: body, syncSize: 0 };
  const sync = writeSync(audio.sync, version, { marker: audio.sync.hadMarker !== false });
  const bytes = new Uint8Array(sync.length + body.length);
  bytes.set(sync, 0);
  bytes.set(body, sync.length);
  return { bytes, syncSize: sync.length };
}

// ---- processing (the audio editor's "negative" -> final clip pipeline) -------------------------

export const defaultProcessingSettings = Object.freeze({
  trimLeftMs: 0,
  trimRightMs: 0,
  autoGain: false,
  detectStartEnd: false,
  dither: false,
  compression: false,
  /** Set false to skip the noise gate altogether. */
  noiseGate: true,
  noise: Object.freeze({ attackTimeMs: 15, releaseTimeMs: 50, holdTimeMs: 50, openThresholdDb: -22, closeThresholdDb: -28 }),
});

const LOG_2_DB = 8.685889638065;
const DB_2_LOG = 0.115129254649;
const DC_OFFSET = 0.00001;

function applyAutoGain(buffer, maxAmp) {
  // Bring the waveform to within 80% of full scale (but never amplify more than 10x).
  let scale = 10;
  if (maxAmp > 0.002) scale = Math.min(scale, 0.8 / (maxAmp + 0.001));
  if (scale > 1) for (let i = 0; i < buffer.length; i++) buffer[i] *= scale;
}

function applyNoiseGate(buffer, sampleRate, noise) {
  const attack = noise.attackTimeMs / 1000;
  const release = noise.releaseTimeMs / 1000;
  const hold = noise.holdTimeMs / 1000;
  const openThreshold = 10 ** (noise.openThresholdDb / 20);
  const closeThreshold = 10 ** (noise.closeThresholdDb / 20);
  if (openThreshold < 0.0001 && closeThreshold < 0.0001) return false;
  const lookAhead = Math.floor(attack * sampleRate);
  const attackRate = 1 / Math.max(1, attack * sampleRate);
  const releaseRate = 1 / Math.max(1, release * sampleRate);
  // Decay the level slowly enough that voiced speech (75 Hz and up) does not re-close the gate.
  const decayRate = (openThreshold - closeThreshold) / ((1 / 75) * sampleRate);
  let attenuation = 0;
  let level = 0;
  let heldTime = 0;
  let isOpen = false;
  const last = buffer.length - 1;
  for (let i = 0; i < buffer.length; i++) {
    const current = Math.abs(buffer[Math.min(i + lookAhead, last)]);
    if (current > openThreshold && !isOpen) isOpen = true;
    if (level < closeThreshold && isOpen) {
      heldTime = 0;
      isOpen = false;
    }
    level = Math.max(level, current) - decayRate;
    if (isOpen) attenuation = Math.min(1, attenuation + attackRate);
    else {
      heldTime += 1 / sampleRate;
      if (heldTime > hold) attenuation = Math.max(0, attenuation - releaseRate);
    }
    buffer[i] *= attenuation;
  }
  return true;
}

function applyCompression(buffer, sampleRate, maxAmplitude) {
  // 5:1 above -8 dB, 1 ms attack, 400 ms release: settings suited to speech.
  const threshold = -8;
  const ratio = 0.2;
  const maxAmplitudeDb = Math.log(Math.max(maxAmplitude, 1e-9)) * LOG_2_DB;
  const makeUpGain = Math.min(3, Math.max(0, -0.4455 - maxAmplitudeDb));
  const attackCoeff = Math.exp(-1 / (0.001 * 1 * sampleRate));
  const releaseCoeff = Math.exp(-1 / (0.001 * 400 * sampleRate));
  const makeUp = Math.exp(makeUpGain * DB_2_LOG);
  let env = DC_OFFSET;
  for (let i = 0; i < buffer.length; i++) {
    const key = Math.log(Math.abs(buffer[i]) + DC_OFFSET) * LOG_2_DB;
    let over = Math.max(0, key - threshold) + DC_OFFSET;
    env = over > env ? over + attackCoeff * (env - over) : over + releaseCoeff * (env - over);
    over = env - DC_OFFSET;
    buffer[i] *= Math.exp(over * (ratio - 1) * DB_2_LOG) * makeUp;
  }
}

/**
 * Turns a recording into a game-ready clip: trim, auto gain, noise gate, compression, silence
 * removal and (for 8-bit output) error-diffused bit reduction, as in SCICompanion's audio dialog.
 * @param {object} source mono Audio (any bit depth)
 * @param {object} [settings] see defaultProcessingSettings
 * @param {{ bitsPerSample?: 8|16, random?: () => number }} [options]
 * @returns {object} a new Audio model
 */
export function processAudio(source, settings = {}, { bitsPerSample = 8, random = Math.random } = {}) {
  const s = { ...defaultProcessingSettings, ...settings, noise: { ...defaultProcessingSettings.noise, ...settings.noise } };
  if (source.stereo) throw new Error('processAudio expects mono audio');
  let buffer = samplesToFloat(source);
  const rate = source.frequency;
  const removeBack = Math.min(Math.floor((rate * s.trimRightMs) / 1000), buffer.length);
  buffer = buffer.subarray(0, buffer.length - removeBack);
  const removeFront = Math.min(Math.floor((rate * s.trimLeftMs) / 1000), buffer.length);
  buffer = buffer.slice(removeFront);

  let hadNoiseGate = false;
  if (buffer.length) {
    let maxAmp = 1;
    if (s.autoGain || s.compression) {
      maxAmp = 0;
      for (let i = 0; i < buffer.length; i++) maxAmp = Math.max(maxAmp, Math.abs(buffer[i]));
    }
    if (s.autoGain) applyAutoGain(buffer, maxAmp);
    hadNoiseGate = s.noiseGate ? applyNoiseGate(buffer, rate, s.noise) : false;
    if (s.compression) applyCompression(buffer, rate, maxAmp);
    if (s.detectStartEnd) {
      let end = buffer.length;
      while (end > 0 && buffer[end - 1] === 0) end--;
      let start = 0;
      while (start < end && buffer[start] === 0) start++;
      buffer = buffer.slice(start, end);
    }
  }

  const sixteen = floatToInt16(buffer);
  let samples = sixteen;
  if (bitsPerSample !== 16) {
    samples = new Uint8Array(sixteen.length);
    let previousError = 0;
    const noise = () => Math.floor(random() * 129) + Math.floor(random() * 129);
    for (let i = 0; i < sixteen.length; i++) {
      let value = sixteen[i];
      // Exact zeros come from the noise gate: keep them silent instead of dithering them.
      if (hadNoiseGate && value !== 0) {
        value += previousError;
        if (s.dither) value += i % 2 === 0 ? noise() : -noise();
      }
      const raw = value + 32768;
      const rounded = Math.max(0, Math.min(raw + 128, 65535));
      const out = rounded >> 8;
      previousError = raw - out * 256;
      samples[i] = out;
    }
  }
  const audio = createAudio({ frequency: rate, bitsPerSample: bitsPerSample === 16 ? 16 : 8, samples });
  audio.isClipped = scanForClipped(audio);
  return audio;
}
