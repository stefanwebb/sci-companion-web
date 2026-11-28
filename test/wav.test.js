import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeWav, encodeWav, importWav, isWav, getWavFileSize, toMono, resample, resampleFloat, convertBitDepth,
  int16ToUint8, uint8ToInt16, samplesToFloat, floatToInt16, MAX_SIERRA_SAMPLE_RATE,
} from '../src/lib/audio/wav.js';

const sine = (frames, rate, hz, amplitude = 0.5) => Float32Array.from({ length: frames }, (_, i) => amplitude * Math.sin((2 * Math.PI * hz * i) / rate));

/** Dominant frequency by counting upward zero crossings. */
function estimateFrequency(floats, rate) {
  let crossings = 0;
  for (let i = 1; i < floats.length; i++) if (floats[i - 1] < 0 && floats[i] >= 0) crossings++;
  return (crossings * rate) / floats.length;
}

test('encode / decode round trips (8 and 16 bit, mono and stereo)', () => {
  const cases = [
    { frequency: 11025, bitsPerSample: 8, stereo: false, samples: Uint8Array.from({ length: 501 }, (_, i) => (i * 7) & 0xff) },
    { frequency: 22050, bitsPerSample: 16, stereo: false, samples: Int16Array.from({ length: 300 }, (_, i) => ((i * 997) % 65536) - 32768) },
    { frequency: 44100, bitsPerSample: 16, stereo: true, samples: Int16Array.from({ length: 400 }, (_, i) => (i % 2 ? -i * 50 : i * 50)) },
    { frequency: 8000, bitsPerSample: 8, stereo: true, samples: Uint8Array.from({ length: 64 }, (_, i) => 255 - i) },
  ];
  for (const audio of cases) {
    const bytes = encodeWav(audio);
    assert.ok(isWav(bytes));
    assert.equal(getWavFileSize(bytes), bytes.length);
    assert.equal(bytes.length % 2, 0, 'chunks are word aligned');
    const back = decodeWav(bytes);
    assert.equal(back.frequency, audio.frequency);
    assert.equal(back.bitsPerSample, audio.bitsPerSample);
    assert.equal(back.stereo, audio.stereo);
    assert.equal(back.signed, audio.bitsPerSample === 16);
    assert.deepEqual(back.samples, audio.samples);
    assert.deepEqual(Buffer.from(encodeWav(back)), Buffer.from(bytes));
  }
});

test('decode tolerates extra chunks and odd formats', () => {
  const base = encodeWav({ frequency: 8000, bitsPerSample: 16, stereo: false, samples: Int16Array.of(1, -2, 3) });
  // Insert a LIST chunk (odd length, padded) between fmt and data.
  const list = Uint8Array.from([...Buffer.from('LIST'), 3, 0, 0, 0, 1, 2, 3, 0]);
  const withList = Uint8Array.from([...base.subarray(0, 36), ...list, ...base.subarray(36)]);
  new DataView(withList.buffer).setUint32(4, withList.length - 8, true);
  assert.deepEqual([...decodeWav(withList).samples], [1, -2, 3]);

  // 24-bit PCM keeps its top 16 bits; 32-bit float is scaled.
  const header = (tag, channels, rate, bits, dataSize) => {
    const b = new Uint8Array(44);
    const v = new DataView(b.buffer);
    b.set(Buffer.from('RIFF'), 0); v.setUint32(4, 36 + dataSize, true); b.set(Buffer.from('WAVEfmt '), 8);
    v.setUint32(16, 16, true); v.setUint16(20, tag, true); v.setUint16(22, channels, true); v.setUint32(24, rate, true);
    v.setUint32(28, rate * channels * bits / 8, true); v.setUint16(32, channels * bits / 8, true); v.setUint16(34, bits, true);
    b.set(Buffer.from('data'), 36); v.setUint32(40, dataSize, true);
    return b;
  };
  const pcm24 = Uint8Array.from([...header(1, 1, 8000, 24, 6), 0x56, 0x34, 0x12, 0x00, 0x00, 0x80]);
  assert.deepEqual([...decodeWav(pcm24).samples], [0x1234, -32768]);
  const floats = new Uint8Array(new Float32Array([0.5, -1, 2]).buffer);
  const pcmFloat = Uint8Array.from([...header(3, 1, 8000, 32, 12), ...floats]);
  assert.deepEqual([...decodeWav(pcmFloat).samples], [16384, -32767, 32767]);

  assert.throws(() => decodeWav(Uint8Array.from(Buffer.from('RIFX0000WAVE'))), /invalid header/);
  assert.throws(() => decodeWav(Uint8Array.from([...header(0x55, 1, 8000, 16, 0)])), /Only uncompressed/);
});

test('MS ADPCM blocks decode (header samples and deltas)', () => {
  // One mono block: predictor 0 (coefficients 256, 0 => next = previous + nibble * delta).
  const fmt = [
    ...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WAVEfmt '), 50, 0, 0, 0,
    2, 0, 1, 0, 0x22, 0x56, 0, 0, 0, 0, 0, 0, 9, 0, 4, 0, 32, 0, 4, 0, 7, 0,
    0, 1, 0, 0, 0, 2, 0, 0xff, 0, 0, 0, 0, 0xc0, 0, 0x40, 0, 0xf0, 0, 0, 0, 0xcc, 1, 0x30, 0xff, 0x88, 1, 0x18, 0xff,
  ];
  const block = [0, 16, 0, 100, 0, 90, 0, 0x1f]; // predictor, delta 16, sample1 100, sample2 90, nibbles +1 and -1
  const bytes = Uint8Array.from([...fmt, ...Buffer.from('data'), block.length + 1, 0, 0, 0, ...block, 0x00]);
  new DataView(bytes.buffer).setUint32(4, bytes.length - 8, true);
  const audio = decodeWav(bytes);
  assert.equal(audio.frequency, 22050);
  assert.equal(audio.bitsPerSample, 16);
  // sample2, sample1, then 100 + 1*16 = 116 (delta adapts to max(16, 230*16/256)=16), then 116 - 16 = 100.
  assert.deepEqual([...audio.samples.subarray(0, 4)], [90, 100, 116, 100]);
});

test('conversions: bit depth, mono, resample', () => {
  assert.deepEqual([...int16ToUint8(Int16Array.of(-32768, -1, 0, 127, 128, 32767))], [0, 128, 128, 128, 129, 255]);
  assert.deepEqual([...uint8ToInt16(Uint8Array.of(0, 128, 255))], [-32768, 0, 32512]);
  const stereo = { frequency: 8000, bitsPerSample: 16, signed: true, stereo: true, samples: Int16Array.of(10, 30, -20, -40) };
  assert.deepEqual([...toMono(stereo).samples], [10, -20]);
  assert.deepEqual([...toMono(stereo, 'mix').samples], [20, -30]);
  assert.equal(toMono(stereo).stereo, false);
  const eight = convertBitDepth(toMono(stereo), 8);
  assert.equal(eight.bitsPerSample, 8);
  assert.equal(eight.signed, false);
  assert.ok(eight.samples instanceof Uint8Array);
  assert.deepEqual([...floatToInt16(samplesToFloat({ bitsPerSample: 16, samples: Int16Array.of(-32768, 0, 12345) }))], [-32768, 0, 12345]);

  // A 1 kHz tone stays a 1 kHz tone at half the sample rate, at about the same level.
  const input = sine(44100, 44100, 1000);
  const out = resampleFloat(input, 44100, 22050);
  assert.equal(out.length, 22050);
  assert.ok(Math.abs(estimateFrequency(out, 22050) - 1000) < 5);
  const peak = out.subarray(1000, 21000).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert.ok(peak > 0.45 && peak < 0.55, `peak ${peak}`);
  // Content above the new Nyquist frequency is filtered out rather than aliased.
  const high = resampleFloat(sine(44100, 44100, 15000), 44100, 22050);
  const highPeak = high.subarray(1000, 21000).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert.ok(highPeak < 0.05, `aliasing ${highPeak}`);

  const audio = { frequency: 44100, bitsPerSample: 16, signed: true, stereo: false, compressed: false, samples: floatToInt16(input) };
  const down = resample(audio, 11025);
  assert.equal(down.frequency, 11025);
  assert.equal(down.samples.length, 11025);
  assert.equal(resample(audio, 44100), audio);
});

test('importWav applies the editor\'s conversions', () => {
  const frames = 4410;
  const left = sine(frames, 44100, 440, 0.6);
  const interleaved = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) { interleaved[i * 2] = Math.round(left[i] * 32767); interleaved[i * 2 + 1] = 0; }
  const wav = encodeWav({ frequency: 44100, bitsPerSample: 16, stereo: true, samples: interleaved });

  const { audio, messages } = importWav(wav);
  assert.deepEqual(messages, ['Extracting left channel from multi-channel wave.', 'Downsampling from 44100Hz to 22050Hz.']);
  assert.equal(audio.frequency, MAX_SIERRA_SAMPLE_RATE);
  assert.equal(audio.bitsPerSample, 16);
  assert.equal(audio.stereo, false);
  assert.equal(audio.samples.length, frames / 2);
  assert.ok(Math.abs(estimateFrequency(samplesToFloat(audio), 22050) - 440) < 12);
  assert.deepEqual(Object.keys(audio).sort(), ['bitsPerSample', 'compressed', 'frequency', 'samples', 'signed', 'stereo']);

  const small = importWav(wav, { maxSampleRate: 11025, limitTo8Bit: true });
  assert.equal(small.audio.frequency, 11025);
  assert.equal(small.audio.bitsPerSample, 8);
  assert.ok(small.audio.samples instanceof Uint8Array);
  assert.equal(small.messages.at(-1), 'Reducing from 16 bits to 8 bits.');

  const plain = importWav(encodeWav({ frequency: 11025, bitsPerSample: 8, stereo: false, samples: Uint8Array.of(1, 2, 3) }));
  assert.deepEqual(plain.messages, []);
  assert.deepEqual([...plain.audio.samples], [1, 2, 3]);
});
