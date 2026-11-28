import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import {
  readAudio, writeAudio, writeAudioClip, createAudio, AudioFlags, AUDIO_MARKER, decodeDPCM8, decodeDPCM16, encodeDPCM8,
  encodeDPCM16, getAudioDuration, getAudioLengthInTicks, formatAudioLength, scanForClipped, findSyncSize, getAudioClipSize,
  processAudio,
} from '../src/lib/resources/audio.js';
import { encodeWav } from '../src/lib/audio/wav.js';

test('template volumes: clips decode and re-encode byte for byte', () => {
  const game = loadTemplateGame('sci11');
  const aud = game.readFile('resource.aud');
  const speech = readAudio(aud, game.version);
  assert.deepEqual(
    { format: speech.format, frequency: speech.frequency, bits: speech.bitsPerSample, signed: speech.signed, stereo: speech.stereo, compressed: speech.compressed, headerSize: speech.headerSize },
    { format: 'sol', frequency: 22050, bits: 8, signed: false, stereo: false, compressed: false, headerSize: 11 },
  );
  assert.ok(speech.samples instanceof Uint8Array);
  assert.equal(speech.samples.length, 31044);
  assert.equal(speech.sync, null);
  assert.ok(Math.abs(getAudioDuration(speech) - 1.408) < 0.001);
  assert.equal(getAudioLengthInTicks(speech), 84);
  assert.equal(formatAudioLength(speech), '00:01');
  assert.equal(getAudioClipSize(aud, 0), aud.length);
  assert.deepEqual(Buffer.from(writeAudio(speech, game.version)), Buffer.from(aud));

  const sfx = game.readFile('resource.sfx');
  const effect = readAudio(sfx, game.version);
  assert.equal(effect.frequency, 11025);
  assert.equal(effect.bitsPerSample, 16);
  assert.equal(effect.signed, true);
  assert.equal(effect.flags, AudioFlags.SixteenBit | AudioFlags.Signed);
  assert.ok(effect.samples instanceof Int16Array);
  assert.equal(effect.samples.length, 46719);
  assert.ok(Math.abs(getAudioDuration(effect) - 4.2376) < 0.001);
  assert.deepEqual(Buffer.from(writeAudio(effect, game.version)), Buffer.from(sfx));
});

test('DPCM decoding matches the reference tables', () => {
  // DPCM8: high nibble first; 0-7 add [0,1,2,3,6,10,15,21], 8-15 subtract the mirrored table.
  assert.deepEqual([...decodeDPCM8(Uint8Array.of(0x17, 0x8f, 0x40))], [129, 150, 129, 129, 135, 135]);
  // Clamps at both ends.
  assert.deepEqual([...decodeDPCM8(Uint8Array.of(0x77, 0x77, 0x77, 0x77)).slice(-2)], [255, 255]);
  assert.deepEqual([...decodeDPCM8(Uint8Array.of(0x88, 0x88, 0x88, 0x88)).slice(-2)], [0, 0]);
  // DPCM16: bit 7 = subtract, low 7 bits index the step table.
  assert.deepEqual([...decodeDPCM16(Uint8Array.of(0x01, 0x7f, 0x7f, 0x7f, 0xff, 0x82))], [8, 16392, 32767, 32767, 16383, 16367]);
  // Stereo keeps one predictor per channel.
  assert.deepEqual([...decodeDPCM16(Uint8Array.of(0x01, 0x02, 0x01, 0x82), true)], [8, 16, 16, 0]);
});

test('DPCM encoders reproduce previously compressed audio exactly', () => {
  let seed = 7;
  const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const codes = Uint8Array.from({ length: 4000 }, () => Math.floor(random() * 256));
  const pcm8 = decodeDPCM8(codes);
  assert.deepEqual(decodeDPCM8(encodeDPCM8(pcm8)), pcm8);
  const pcm16 = decodeDPCM16(codes);
  assert.deepEqual(decodeDPCM16(encodeDPCM16(pcm16)), pcm16);
  const stereo = decodeDPCM16(codes, true);
  assert.deepEqual(decodeDPCM16(encodeDPCM16(stereo, true), true), stereo);

  // Fresh audio is tracked closely.
  const tone = Uint8Array.from({ length: 2000 }, (_, i) => 128 + Math.round(90 * Math.sin(i / 9)));
  const approx = decodeDPCM8(encodeDPCM8(tone));
  let worst = 0;
  for (let i = 8; i < tone.length; i++) worst = Math.max(worst, Math.abs(approx[i] - tone[i]));
  assert.ok(worst <= 4, `DPCM8 error ${worst}`);
});

test('SOL variants: compressed, header sizes, bare header, raw, wav', () => {
  const samples = decodeDPCM8(Uint8Array.from({ length: 300 }, (_, i) => (i * 37) & 0xff));
  const audio = { ...createAudio({ frequency: 11025, bitsPerSample: 8, samples }), compressed: true };
  const bytes = writeAudio(audio);
  assert.deepEqual([...bytes.subarray(0, 13)], [AUDIO_MARKER, 11, 0x53, 0x4f, 0x4c, 0, 0x11, 0x2b, AudioFlags.DPCM, 300 & 0xff, 300 >> 8, 0, 0]);
  const back = readAudio(bytes);
  assert.equal(back.compressed, true);
  assert.deepEqual(back.samples, samples);

  // 12 byte headers (later games) are kept.
  const twelve = writeAudio({ ...createAudio({ frequency: 22050, bitsPerSample: 16, samples: Int16Array.of(1, -1, 300) }), headerSize: 12 });
  assert.equal(twelve[1], 12);
  assert.equal(twelve.length, 14 + 6);
  assert.deepEqual([...readAudio(twelve).samples], [1, -1, 300]);
  assert.deepEqual(Buffer.from(writeAudio(readAudio(twelve))), Buffer.from(twelve));

  // 7 byte headers have no size field: the data runs to the end.
  const seven = Uint8Array.from([AUDIO_MARKER, 7, 0x53, 0x4f, 0x4c, 0, 0x40, 0x1f, 0, 9, 8, 7]);
  assert.deepEqual([...readAudio(seven).samples], [9, 8, 7]);
  assert.equal(readAudio(seven).frequency, 8000);

  // Header without the two leading bytes, raw SCI1 samples, and WAV.
  assert.deepEqual(readAudio(bytes.subarray(2)).samples, samples);
  const raw = readAudio(Uint8Array.of(128, 129, 130));
  assert.deepEqual([raw.format, raw.frequency, raw.samples.length], ['raw', 11025, 3]);
  assert.deepEqual([...writeAudio(raw)], [128, 129, 130]);
  const wav = encodeWav({ frequency: 22050, bitsPerSample: 16, stereo: false, samples: Int16Array.of(5, 6, 7) });
  const fromWav = readAudio(wav);
  assert.equal(fromWav.format, 'wav');
  assert.deepEqual([...fromWav.samples], [5, 6, 7]);
  assert.deepEqual(Buffer.from(writeAudio(fromWav)), Buffer.from(wav));
  // A game whose volumes hold WAV files gets WAV for new audio too.
  assert.deepEqual(Buffer.from(writeAudio(createAudio({ frequency: 22050, bitsPerSample: 16, samples: Int16Array.of(5, 6, 7) }), { AudioIsWav: true })), Buffer.from(wav));
});

test('clips with lip-sync data', () => {
  const audio = createAudio({ frequency: 11025, bitsPerSample: 8, samples: Uint8Array.of(128, 200, 128, 60) });
  audio.sync = { entries: [{ tick: 0, cel: 1 }, { tick: 12, cel: 3 }], rawData: Uint8Array.of(0x7b, 0x7b, 0x7d, 0x7d) };
  const { bytes, syncSize } = writeAudioClip(audio);
  assert.equal(syncSize, 2 + 8 + 2 + 4);
  assert.equal(findSyncSize(bytes), syncSize);
  assert.equal(getAudioClipSize(bytes, 0, { syncSize }), bytes.length);
  for (const options of [{ syncSize }, {}]) {
    const back = readAudio(bytes, undefined, options);
    assert.deepEqual(back.sync.entries, audio.sync.entries);
    assert.deepEqual([...back.sync.rawData], [0x7b, 0x7b, 0x7d, 0x7d]);
    assert.deepEqual([...back.samples], [128, 200, 128, 60]);
    assert.deepEqual(Buffer.from(writeAudioClip(back).bytes), Buffer.from(bytes));
  }
  const plain = writeAudioClip(createAudio({ samples: Uint8Array.of(1) }));
  assert.equal(plain.syncSize, 0);
  assert.equal(findSyncSize(plain.bytes), 0);
});

test('clipping scan and processing pipeline', () => {
  assert.equal(scanForClipped({ bitsPerSample: 8, samples: Uint8Array.of(1, 128, 254) }), false);
  assert.equal(scanForClipped({ bitsPerSample: 8, samples: Uint8Array.of(1, 255) }), true);
  assert.equal(scanForClipped({ bitsPerSample: 16, samples: Int16Array.of(-32768) }), true);

  // One second: 0.25 s of silence, 0.5 s of a quiet tone, 0.25 s of silence.
  const rate = 8000;
  const samples = Int16Array.from({ length: rate }, (_, i) => (i >= 2000 && i < 6000 ? Math.round(4000 * Math.sin(i / 3)) : 0));
  const source = createAudio({ frequency: rate, bitsPerSample: 16, samples });

  const trimmed = processAudio(source, { trimLeftMs: 250, trimRightMs: 250, noiseGate: false }, { bitsPerSample: 16 });
  assert.equal(trimmed.samples.length, 4000);
  assert.deepEqual([...trimmed.samples.subarray(0, 50)], [...samples.subarray(2000, 2050)]);

  const loud = processAudio(source, { autoGain: true, noiseGate: false }, { bitsPerSample: 16 });
  const peak = loud.samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert.ok(peak > 0.75 * 32768 && peak < 0.85 * 32768, `auto gain peak ${peak}`);

  const gated = processAudio(source, { autoGain: true, detectStartEnd: true }, { bitsPerSample: 8 });
  assert.ok(gated.samples instanceof Uint8Array);
  assert.ok(gated.samples.length > 3500 && gated.samples.length < 5000, `silence removed: ${gated.samples.length}`);
  assert.equal(gated.frequency, rate);

  const squashed = processAudio(source, { autoGain: true, compression: true, noiseGate: false }, { bitsPerSample: 16 });
  assert.equal(squashed.isClipped, false);
  assert.throws(() => processAudio({ ...source, stereo: true }), /mono/);
});
