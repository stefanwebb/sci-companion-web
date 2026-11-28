// WAV (RIFF) encode / decode and the conversions SCICompanion applies when importing a .wav as an
// SCI audio resource (cf. Util/SoundUtil.cpp, Util/AudioProcessing.cpp).
//
// All functions work on the same plain "Audio" model as resources/audio.js:
//   { frequency, bitsPerSample: 8|16, signed, stereo, compressed: false, samples }
// where `samples` is a Uint8Array (8-bit unsigned) or Int16Array (16-bit signed); stereo samples are
// interleaved L R L R.

import { ByteReader, ByteWriter } from '../core/stream.js';

/** Highest sample rate SCI1.1 audio resources use; imports above this are resampled down. */
export const MAX_SIERRA_SAMPLE_RATE = 22050;

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_ADPCM = 2;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

const tag = (s) => (s.charCodeAt(0) | (s.charCodeAt(1) << 8) | (s.charCodeAt(2) << 16) | (s.charCodeAt(3) << 24)) >>> 0;
const RIFF = tag('RIFF');
const WAVE = tag('WAVE');
const FMT = tag('fmt ');
const DATA = tag('data');

export function isWav(bytes) {
  return bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45;
}

/** Total size of the RIFF file that starts at `offset` (header included), or 0 if there is none. */
export function getWavFileSize(bytes, offset = 0) {
  if (offset + 8 > bytes.length) return 0;
  const r = new ByteReader(bytes, offset);
  if (r.u32() !== RIFF) return 0;
  return r.u32() + 8;
}

const clamp16 = (v) => (v > 32767 ? 32767 : v < -32768 ? -32768 : v);

// Microsoft ADPCM (format tag 2), used by a few late SCI1.1 CD games for their audio volumes.
const ADPCM_ADAPTATION = [230, 230, 230, 230, 307, 409, 512, 614, 768, 614, 512, 409, 307, 230, 230, 230];
const ADPCM_COEFF1 = [256, 512, 0, 192, 240, 460, 392];
const ADPCM_COEFF2 = [0, -256, 0, 64, 0, -208, -232];

function decodeMsAdpcm(data, channels, blockAlign, coefficients) {
  const out = [];
  const coeff1 = coefficients ? coefficients.map((c) => c[0]) : ADPCM_COEFF1;
  const coeff2 = coefficients ? coefficients.map((c) => c[1]) : ADPCM_COEFF2;
  for (let blockStart = 0; blockStart + 7 * channels <= data.length; blockStart += blockAlign) {
    const blockEnd = Math.min(data.length, blockStart + blockAlign);
    let p = blockStart;
    const c1 = []; const c2 = []; const delta = []; const s1 = []; const s2 = [];
    const i16 = () => { const v = data[p] | (data[p + 1] << 8); p += 2; return v > 32767 ? v - 65536 : v; };
    for (let ch = 0; ch < channels; ch++) {
      const predictor = Math.min(data[p++], coeff1.length - 1);
      c1[ch] = coeff1[predictor];
      c2[ch] = coeff2[predictor];
    }
    for (let ch = 0; ch < channels; ch++) delta[ch] = i16();
    for (let ch = 0; ch < channels; ch++) s1[ch] = i16();
    for (let ch = 0; ch < channels; ch++) s2[ch] = i16();
    for (let ch = 0; ch < channels; ch++) out.push(s2[ch]);
    for (let ch = 0; ch < channels; ch++) out.push(s1[ch]);
    let ch = 0;
    while (p < blockEnd) {
      const byte = data[p++];
      for (const nibble of [byte >> 4, byte & 0x0f]) {
        const signed = nibble & 8 ? nibble - 16 : nibble;
        let predicted = Math.trunc((s1[ch] * c1[ch] + s2[ch] * c2[ch]) / 256) + signed * delta[ch];
        predicted = clamp16(predicted);
        s2[ch] = s1[ch];
        s1[ch] = predicted;
        delta[ch] = Math.max(16, Math.trunc((ADPCM_ADAPTATION[nibble] * delta[ch]) / 256));
        out.push(predicted);
        ch = (ch + 1) % channels;
      }
    }
  }
  return Int16Array.from(out);
}

/**
 * Decodes a WAV file.
 * 8-bit PCM stays 8-bit unsigned and 16-bit PCM stays 16-bit signed (lossless); 24/32-bit PCM, float
 * and MS ADPCM data is converted to 16-bit. More than two channels are reduced to the first two.
 * @param {Uint8Array} bytes
 * @returns {{ frequency: number, bitsPerSample: number, signed: boolean, stereo: boolean, compressed: boolean,
 *   samples: Uint8Array|Int16Array, format: 'wav', sourceFormat: number, sourceBits: number, sourceChannels: number, byteLength: number }}
 */
export function decodeWav(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!isWav(data)) throw new Error('Wave file: invalid header.');
  const r = new ByteReader(data, 4);
  const riffSize = r.u32();
  const fileEnd = Math.min(data.length, riffSize + 8);
  r.skip(4);

  let fmt = null;
  let pcm = null;
  while (r.pos + 8 <= fileEnd) {
    const id = r.u32();
    const size = r.u32();
    const start = r.pos;
    const end = Math.min(data.length, start + size);
    if (id === FMT) {
      if (size < 16) throw new Error('Wave file: invalid fmt header.');
      fmt = {
        formatTag: r.u16(), channels: r.u16(), sampleRate: r.u32(), bytesPerSecond: r.u32(), blockAlign: r.u16(), bitsPerSample: r.u16(),
      };
      if (fmt.formatTag === WAVE_FORMAT_EXTENSIBLE && size >= 26) {
        r.skip(8); // cbSize, valid bits, channel mask
        fmt.formatTag = r.u16();
      } else if (fmt.formatTag === WAVE_FORMAT_ADPCM && size >= 22) {
        r.skip(2); // cbSize
        fmt.samplesPerBlock = r.u16();
        const count = r.u16();
        if (r.pos + count * 4 <= end) {
          fmt.coefficients = [];
          for (let i = 0; i < count; i++) fmt.coefficients.push([r.i16(), r.i16()]);
        }
      }
    } else if (id === DATA) {
      pcm = data.subarray(start, end);
      if (fmt) break;
    }
    r.seek(start + size + (size & 1));
  }
  if (!fmt) throw new Error('Unable to find wave fmt marker.');
  if (!pcm) throw new Error('Unable to find wave data marker.');
  if (fmt.channels < 1) throw new Error('Wave file: no channels.');

  const sourceChannels = fmt.channels;
  const keep = Math.min(2, sourceChannels);
  let samples;
  let bits = fmt.bitsPerSample;
  if (fmt.formatTag === WAVE_FORMAT_PCM) {
    const bytesPer = bits / 8;
    if (![1, 2, 3, 4].includes(bytesPer)) throw new Error(`${bits} bits per sample: Only 8, 16, 24 or 32 bit sound supported`);
    const frames = Math.floor(pcm.length / (bytesPer * sourceChannels));
    samples = bytesPer === 1 ? new Uint8Array(frames * keep) : new Int16Array(frames * keep);
    for (let f = 0; f < frames; f++) {
      for (let ch = 0; ch < keep; ch++) {
        const p = (f * sourceChannels + ch) * bytesPer;
        if (bytesPer === 1) samples[f * keep + ch] = pcm[p];
        else { // little endian signed: keep the top 16 bits
          const v = pcm[p + bytesPer - 2] | (pcm[p + bytesPer - 1] << 8);
          samples[f * keep + ch] = v > 32767 ? v - 65536 : v;
        }
      }
    }
    if (bytesPer > 2) bits = 16;
  } else if (fmt.formatTag === WAVE_FORMAT_IEEE_FLOAT && (bits === 32 || bits === 64)) {
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const bytesPer = bits / 8;
    const frames = Math.floor(pcm.length / (bytesPer * sourceChannels));
    samples = new Int16Array(frames * keep);
    for (let f = 0; f < frames; f++) {
      for (let ch = 0; ch < keep; ch++) {
        const p = (f * sourceChannels + ch) * bytesPer;
        const v = bits === 32 ? view.getFloat32(p, true) : view.getFloat64(p, true);
        samples[f * keep + ch] = clamp16(Math.round(v * 32767));
      }
    }
    bits = 16;
  } else if (fmt.formatTag === WAVE_FORMAT_ADPCM) {
    const all = decodeMsAdpcm(pcm, sourceChannels, fmt.blockAlign || pcm.length, fmt.coefficients);
    if (keep === sourceChannels) samples = all;
    else {
      const frames = Math.floor(all.length / sourceChannels);
      samples = new Int16Array(frames * keep);
      for (let f = 0; f < frames; f++) for (let ch = 0; ch < keep; ch++) samples[f * keep + ch] = all[f * sourceChannels + ch];
    }
    bits = 16;
  } else {
    throw new Error('Only uncompressed (PCM) and MS ADPCM wave files are supported');
  }

  return {
    format: 'wav',
    frequency: fmt.sampleRate,
    bitsPerSample: bits,
    signed: bits === 16,
    stereo: keep === 2,
    compressed: false,
    samples,
    sourceFormat: fmt.formatTag,
    sourceBits: fmt.bitsPerSample,
    sourceChannels,
    byteLength: fileEnd,
  };
}

/**
 * Encodes audio as a PCM WAV file (8-bit unsigned or 16-bit signed, mono or stereo).
 * @param {{ frequency: number, bitsPerSample: number, stereo?: boolean, samples: Uint8Array|Int16Array }} audio
 * @returns {Uint8Array}
 */
export function encodeWav(audio) {
  const bits = audio.bitsPerSample === 16 ? 16 : 8;
  const channels = audio.stereo ? 2 : 1;
  const blockAlign = channels * (bits / 8);
  const samples = audio.samples;
  const dataSize = samples.length * (bits / 8);
  const w = new ByteWriter(44 + dataSize + 1);
  w.u32(RIFF).u32(36 + dataSize + (dataSize & 1)).u32(WAVE);
  w.u32(FMT).u32(16).u16(WAVE_FORMAT_PCM).u16(channels).u32(audio.frequency).u32(audio.frequency * blockAlign).u16(blockAlign).u16(bits);
  w.u32(DATA).u32(dataSize);
  if (bits === 8) {
    w.bytes(samples instanceof Uint8Array ? samples : Uint8Array.from(samples));
  } else {
    for (let i = 0; i < samples.length; i++) w.u16(samples[i] & 0xffff);
  }
  if (dataSize & 1) w.u8(0);
  return w.toUint8Array();
}

// ---- conversions -----------------------------------------------------------------------------

/** Samples as floats in -1..1 (one Float32Array, interleaved if stereo). */
export function samplesToFloat(audio) {
  const s = audio.samples;
  const out = new Float32Array(s.length);
  if (audio.bitsPerSample === 16) for (let i = 0; i < s.length; i++) out[i] = s[i] / 32768;
  else for (let i = 0; i < s.length; i++) out[i] = (s[i] - 128) / 128;
  return out;
}

export function floatToInt16(floats) {
  const out = new Int16Array(floats.length);
  for (let i = 0; i < floats.length; i++) out[i] = clamp16(Math.round(floats[i] * 32768));
  return out;
}

/** 16-bit signed -> 8-bit unsigned, rounding to nearest (no dither). */
export function int16ToUint8(samples) {
  const out = new Uint8Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = Math.min(65535, samples[i] + 32768 + 128) >> 8;
  return out;
}

export function uint8ToInt16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = (samples[i] - 128) << 8;
  return out;
}

const withSamples = (audio, samples, extra = {}) => ({
  ...audio, samples, bitsPerSample: samples instanceof Uint8Array ? 8 : 16, signed: !(samples instanceof Uint8Array), compressed: false, ...extra,
});

/** Converts to 8-bit unsigned or 16-bit signed samples (returns the same object when nothing changes). */
export function convertBitDepth(audio, bitsPerSample) {
  if (audio.bitsPerSample === bitsPerSample) return audio;
  return withSamples(audio, bitsPerSample === 8 ? int16ToUint8(audio.samples) : uint8ToInt16(audio.samples));
}

/**
 * Reduces stereo to mono. 'left' keeps the left channel (what SCICompanion does on import),
 * 'mix' averages both channels.
 */
export function toMono(audio, mode = 'left') {
  if (!audio.stereo) return audio;
  const s = audio.samples;
  const frames = s.length >> 1;
  const out = new s.constructor(frames);
  for (let i = 0; i < frames; i++) out[i] = mode === 'mix' ? (s[i * 2] + s[i * 2 + 1]) >> 1 : s[i * 2];
  return withSamples(audio, out, { stereo: false });
}

/**
 * Band-limited resampling with a Hann-windowed sinc kernel (a small stand-in for r8brain).
 * @param {Float32Array} input one channel
 * @returns {Float32Array}
 */
export function resampleFloat(input, fromRate, toRate) {
  if (fromRate === toRate || !input.length) return Float32Array.from(input);
  const ratio = toRate / fromRate;
  const outLength = Math.max(1, Math.round(input.length * ratio));
  const out = new Float32Array(outLength);
  const cutoff = Math.min(1, ratio) * 0.95; // relative to the input Nyquist; leave a small guard band
  const halfWidth = Math.ceil(16 / Math.min(1, ratio));
  for (let i = 0; i < outLength; i++) {
    const center = i / ratio;
    const first = Math.max(0, Math.ceil(center - halfWidth));
    const last = Math.min(input.length - 1, Math.floor(center + halfWidth));
    let sum = 0;
    let weight = 0;
    for (let j = first; j <= last; j++) {
      const x = j - center;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * cutoff * x) / (Math.PI * cutoff * x);
      const window = 0.5 + 0.5 * Math.cos((Math.PI * x) / halfWidth);
      const k = sinc * window;
      sum += input[j] * k;
      weight += k;
    }
    out[i] = weight ? sum / weight : 0;
  }
  return out;
}

/** Resamples audio (mono or stereo) to another sample rate, keeping its bit depth. */
export function resample(audio, toRate) {
  if (audio.frequency === toRate) return audio;
  const channels = audio.stereo ? 2 : 1;
  const floats = samplesToFloat(audio);
  const frames = Math.floor(floats.length / channels);
  const resampled = [];
  for (let ch = 0; ch < channels; ch++) {
    const one = new Float32Array(frames);
    for (let i = 0; i < frames; i++) one[i] = floats[i * channels + ch];
    resampled.push(resampleFloat(one, audio.frequency, toRate));
  }
  const outFrames = resampled[0].length;
  const mixed = new Float32Array(outFrames * channels);
  for (let ch = 0; ch < channels; ch++) for (let i = 0; i < outFrames; i++) mixed[i * channels + ch] = resampled[ch][i];
  const as16 = floatToInt16(mixed);
  return withSamples(audio, audio.bitsPerSample === 8 ? int16ToUint8(as16) : as16, { frequency: toRate });
}

/**
 * Imports a WAV file the way SCICompanion does: left channel only, at most `maxSampleRate` Hz,
 * optionally reduced to 8 bits (needed for samples embedded in SCI1 sound resources).
 * @param {Uint8Array} bytes
 * @param {{ maxSampleRate?: number, limitTo8Bit?: boolean, mono?: 'left'|'mix' }} [options]
 * @returns {{ audio: object, messages: string[] }} `messages` lists the conversions that were applied
 */
export function importWav(bytes, { maxSampleRate = MAX_SIERRA_SAMPLE_RATE, limitTo8Bit = false, mono = 'left' } = {}) {
  let audio = decodeWav(bytes);
  const messages = [];
  if (audio.sourceFormat === WAVE_FORMAT_ADPCM) messages.push('Decoding MS ADPCM compressed wave.');
  if (audio.sourceFormat !== WAVE_FORMAT_ADPCM && audio.sourceBits !== 8 && audio.sourceBits !== 16) {
    messages.push(`Reducing from ${audio.sourceBits} bits to 16 bits.`);
  }
  if (audio.sourceChannels !== 1) {
    messages.push(mono === 'mix' ? 'Mixing multi-channel wave down to mono.' : 'Extracting left channel from multi-channel wave.');
    audio = toMono(audio, mono);
  }
  if (audio.frequency > maxSampleRate) {
    messages.push(`Downsampling from ${audio.frequency}Hz to ${maxSampleRate}Hz.`);
    audio = resample(audio, maxSampleRate);
  }
  if (limitTo8Bit && audio.bitsPerSample !== 8) {
    messages.push('Reducing from 16 bits to 8 bits.');
    audio = convertBitDepth(audio, 8);
  }
  // The result is plain PCM, no longer tied to the WAV container: the caller decides how to store it.
  const { format, sourceFormat, sourceBits, sourceChannels, byteLength, ...clean } = audio;
  return { audio: clean, messages };
}
