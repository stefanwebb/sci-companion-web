import test from 'node:test';
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { SoundFormat } from '../src/lib/core/version.js';
import {
  exportResource, getImporter, detectImporter, defaultExportFormat, getModelCodec,
} from '../src/lib/convert/index.js';
import { parseDevice, parseDeviceList, deviceAlias, importMidiSound } from '../src/lib/convert/sound.js';
import { readSound, writeSound, DeviceType } from '../src/lib/resources/sound.js';
import { parseMidiFile, exportMidi, defaultExportDevice } from '../src/lib/audio/midi-file.js';
import { decodeWav } from '../src/lib/audio/wav.js';
import { createAudio, writeAudio } from '../src/lib/resources/audio.js';
import { writeSync, readSync } from '../src/lib/resources/sync.js';
import { listAudio } from '../src/lib/resources/audio-map.js';
import { clipToWav, readClip } from '../src/lib/project/audio-clips.js';
import { fromJSONText } from '../src/lib/convert/json-model.js';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';

const text = (bytes) => (typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes));
const asBytes = (item) => (typeof item.bytes === 'string' ? new TextEncoder().encode(item.bytes) : item.bytes);

/** Note-ons (tick, channel, key, velocity) in a MIDI file, sorted. */
function midiNotes(bytes) {
  const out = [];
  for (const track of parseMidiFile(bytes).tracks) {
    for (const e of track.events) if (e.command === 0x90 && e.data2 > 0) out.push(`${e.tick}:${e.channel}:${e.data1}:${e.data2}`);
  }
  return out.sort();
}

/** Export a sound as MIDI, import it back over itself, and check notes, loop point and cues survive. */
async function midiRoundTrip(game, blob) {
  const sound = readSound(blob.data, game.version);
  const device = defaultExportDevice(sound);
  const options = device === null ? {} : { device: String(device) };
  const [item] = await exportResource(game, blob, 'mid', options);
  assert.match(item.name, /^sound\.\d{3,}\.mid$/);
  const importer = detectImporter(ResourceType.Sound, item.name, item.bytes);
  assert.equal(importer.format, 'mid');
  const [result] = await importer.run(game, { type: ResourceType.Sound, number: blob.number, files: [item], existing: blob },
    device === null ? {} : { devices: String(device) });
  const back = readSound(result.bytes, game.version);
  assert.equal(back.format, sound.format, `sound ${blob.number}: format`);
  assert.equal(back.loopPoint, sound.loopPoint, `sound ${blob.number}: loop point`);
  assert.deepEqual(back.cues, sound.cues, `sound ${blob.number}: cues`);
  assert.deepEqual(midiNotes(exportMidi(back, device === null ? {} : { device })), midiNotes(item.bytes), `sound ${blob.number}: notes`);
}

test('convert sound: MIDI is the default export and round-trips (templates)', async () => {
  for (const which of ['sci0', 'sci11']) {
    const game = loadTemplateGame(which);
    const sounds = game.list(ResourceType.Sound);
    assert.ok(sounds.length > 0);
    for (const blob of sounds) {
      assert.equal(defaultExportFormat(ResourceType.Sound, game, blob), 'mid');
      await midiRoundTrip(game, blob);
    }
  }
});

test('convert sound: JSON round trip is byte exact (templates)', async () => {
  for (const which of ['sci0', 'sci11']) {
    const game = loadTemplateGame(which);
    for (const blob of game.list(ResourceType.Sound)) {
      const [item] = await exportResource(game, blob, 'json');
      const doc = fromJSONText(text(item.bytes));
      assert.equal(doc.type, 'sound');
      const [result] = await getImporter(ResourceType.Sound, 'json').run(game, { type: ResourceType.Sound, number: blob.number, files: [item] });
      assert.deepEqual(result.bytes, blob.data);
    }
  }
});

test('convert sound: MIDI export options and import options', async () => {
  const game = loadTemplateGame('sci11');
  const blob = game.list(ResourceType.Sound)[0];
  const sound = readSound(blob.data, game.version);
  assert.equal(parseDevice('gm', sound), DeviceType.SCI1_GM);
  assert.equal(parseDevice('0x0c', sound), DeviceType.SCI1_RolandGM);
  assert.equal(parseDevice('$12', sound), DeviceType.SCI1_PCSpeaker);
  assert.equal(parseDevice('7', sound), 7);
  assert.equal(deviceAlias(DeviceType.SCI1_RolandGM, sound), 'mt32');
  assert.throws(() => parseDevice('casio', sound), /Unknown device "casio".*gm = General MIDI/);
  const sci0 = { format: SoundFormat.SCI0, sci0Early: false };
  assert.deepEqual(parseDeviceList('mt32, adlib,gm', sci0), [DeviceType.RolandMT32, DeviceType.Adlib, DeviceType.NewGM]);
  await assert.rejects(exportResource(game, blob, 'mid', { device: 'casio' }), /Unknown device/);
  const [marked] = await exportResource(game, blob, 'mid', { device: 'gm', markers: true });
  assert.ok(parseMidiFile(marked.bytes).tracks.length >= 2);

  // Import only for General MIDI, at another tempo (the tempo is folded into the 60 ticks/s timing on write).
  const [mid] = await exportResource(game, blob, 'mid', { device: 'gm' });
  const imported = importMidiSound(game, mid.bytes, { devices: 'gm', tempo: 240 });
  assert.deepEqual(imported.tracks.map((t) => t.type), [DeviceType.SCI1_GM]);
  const written = readSound(writeSound(imported, game.version), game.version);
  assert.ok(Math.abs(written.totalTicks - sound.totalTicks / 2) <= 1, `${written.totalTicks} vs ${sound.totalTicks}`);
});

test('convert sound: the digital sample exports as WAV', async () => {
  const game = loadTemplateGame('sci11');
  const blob = game.list(ResourceType.Sound)[0];
  await assert.rejects(exportResource(game, blob, 'wav'), /doesn't apply/);
  const sound = readSound(blob.data, game.version);
  const samples = Uint8Array.from({ length: 1000 }, (_, i) => 128 + Math.round(60 * Math.sin(i / 5)));
  const { setDigitalSample } = await import('../src/lib/resources/sound-ops.js');
  setDigitalSample(sound, { frequency: 11025, data: samples });
  game.put(ResourceType.Sound, 50, writeSound(sound, game.version));
  const [item] = await exportResource(game, game.get(ResourceType.Sound, 50), 'wav');
  const wav = decodeWav(item.bytes);
  assert.equal(wav.frequency, 11025);
  assert.deepEqual(wav.samples, samples);
});

test('convert audio: an Audio resource exports as WAV', async () => {
  const game = loadTemplateGame('sci11');
  const samples = Int16Array.from({ length: 2205 }, (_, i) => Math.round(8000 * Math.sin(i / 7)));
  game.put(ResourceType.Audio, 7, writeAudio(createAudio({ frequency: 22050, bitsPerSample: 16, samples }), game.version));
  const blob = game.get(ResourceType.Audio, 7);
  assert.equal(defaultExportFormat(ResourceType.Audio, game, blob), 'wav');
  const [item] = await exportResource(game, blob, 'wav');
  assert.equal(item.name, 'audio.007.wav');
  const wav = decodeWav(item.bytes);
  assert.equal(wav.frequency, 22050);
  assert.equal(wav.bitsPerSample, 16);
  assert.deepEqual(wav.samples, samples);
});

test('convert sync: txt and json export and import', async () => {
  const game = loadTemplateGame('sci11');
  const sync = { entries: [{ tick: 0, cel: 0 }, { tick: 5, cel: 2 }, { tick: 11, cel: 7 }, { tick: 20, cel: 0 }], rawData: null };
  game.put(ResourceType.Sync, 3, writeSync(sync, game.version));
  const blob = game.get(ResourceType.Sync, 3);
  assert.equal(defaultExportFormat(ResourceType.Sync, game, blob), 'txt');
  const [txt] = await exportResource(game, blob, 'txt');
  assert.equal(txt.name, 'sync.003.txt');
  assert.equal(text(txt.bytes), '0\t0\n5\t2\n11\t7\n20\t0\n');
  const fromText = await detectImporter(ResourceType.Sync, txt.name, asBytes(txt)).run(game, { type: ResourceType.Sync, number: 3, files: [{ name: txt.name, bytes: asBytes(txt) }] });
  assert.deepEqual(fromText[0].bytes, blob.data);
  const [json] = await exportResource(game, blob, 'json');
  const fromJson = await getImporter(ResourceType.Sync, 'json').run(game, { type: ResourceType.Sync, number: 3, files: [json] });
  assert.deepEqual(fromJson[0].bytes, blob.data);
  assert.deepEqual(readSync(fromJson[0].bytes).entries, sync.entries);
});

test('convert map: audio maps are readable as JSON, not writable', async () => {
  const game = loadTemplateGame('sci11');
  const main = game.get(ResourceType.AudioMap, 65535);
  const [item] = await exportResource(game, main, 'json');
  const doc = fromJSONText(text(item.bytes));
  assert.equal(doc.model.isMain, true);
  assert.deepEqual(doc.model.entries.map((e) => e.number), [1]);
  const speech = fromJSONText(text((await exportResource(game, game.get(ResourceType.AudioMap, 110), 'json'))[0].bytes));
  assert.equal(speech.model.isMain, false);
  assert.deepEqual(speech.model.entries.map((e) => [e.noun, e.verb, e.condition, e.sequence]), [[2, 1, 0, 1]]);
  await assert.rejects(getImporter(ResourceType.AudioMap, 'json').run(game, { type: ResourceType.AudioMap, number: 110, files: [item] }), /read-only/);
  // validate uses the codec
  assert.ok(getModelCodec(ResourceType.AudioMap).read(main.data, game.version, { game, number: 65535 }).entries.length);
});

test('convert sound / audio: template audio clips extract to valid WAV files', () => {
  const game = loadTemplateGame('sci11');
  const clips = listAudio(game);
  assert.equal(clips.length, 2);
  for (const clip of clips) {
    const audio = readClip(game, clip);
    const wav = decodeWav(clipToWav(game, clip));
    assert.equal(wav.frequency, audio.frequency);
    assert.equal(wav.samples.length, audio.samples.length);
  }
});

// ---- opt-in: real games ------------------------------------------------------------------------

const extra = listExtraGameFolders();

test('convert sound: every sound of the extra games exports as MIDI and re-imports', { skip: !extra.length && 'set SCI_TEST_GAMES to run' }, async () => {
  for (const dir of extra) {
    const game = new Game(readFolder(dir));
    for (const blob of game.list(ResourceType.Sound)) {
      try {
        await midiRoundTrip(game, blob);
      } catch (e) {
        e.message = `${basename(dir)}: ${e.message}`;
        throw e;
      }
    }
  }
});

test('convert audio: every audio clip of the extra games extracts to a valid WAV', { skip: !extra.length && 'set SCI_TEST_GAMES to run' }, () => {
  for (const dir of extra) {
    const game = new Game(readFolder(dir));
    for (const clip of listAudio(game)) {
      const audio = readClip(game, clip);
      const wav = decodeWav(clipToWav(game, clip));
      assert.equal(wav.frequency, audio.frequency, `${basename(dir)} clip ${clip.number}`);
      assert.equal(wav.samples.length, audio.samples.length, `${basename(dir)} clip ${clip.number}`);
    }
    for (const blob of game.list(ResourceType.Sync)) {
      const sync = readSync(blob.data, game.version);
      assert.ok(Array.isArray(sync.entries));
    }
  }
});
