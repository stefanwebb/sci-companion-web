import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Synth, noteToFrequency, velocityToGain, pitchBendToSemitones, programFamily, getPatch, getDrum, MT32_TO_GM, FAMILY_NAMES,
  createMidiOutputAdapter, listMidiOutputs,
} from '../src/lib/audio/synth.js';

// A recording stand-in for the Web Audio API: enough to check what the synth builds and schedules.
class FakeParam {
  constructor(value) { this.value = value; this.events = []; }
  setValueAtTime(value, time) { this.events.push({ type: 'set', value, time }); return this; }
  setTargetAtTime(value, time, constant) { assert.ok(constant > 0); this.events.push({ type: 'target', value, time, constant }); return this; }
  linearRampToValueAtTime(value, time) { this.events.push({ type: 'linear', value, time }); return this; }
  exponentialRampToValueAtTime(value, time) { assert.ok(value > 0); this.events.push({ type: 'exp', value, time }); return this; }
  cancelScheduledValues(time) { this.events = this.events.filter((e) => e.time < time); this.events.push({ type: 'cancel', time }); return this; }
}
class FakeNode {
  constructor(ctx, kind) {
    this.ctx = ctx; this.kind = kind; this.outputs = []; this.startTime = null; this.stopTime = null; this.type = 'sine';
    for (const p of ['gain', 'frequency', 'detune', 'Q', 'pan', 'playbackRate']) this[p] = new FakeParam(p === 'gain' || p === 'playbackRate' ? 1 : 0);
    ctx.nodes.push(this);
  }
  connect(target) { this.outputs.push(target); return target; }
  disconnect() { this.outputs = []; }
  start(time) { assert.equal(this.startTime, null, 'started twice'); this.startTime = time; }
  stop(time) { this.stopTime = time; }
}
class FakeContext {
  constructor() { this.currentTime = 0; this.sampleRate = 44100; this.nodes = []; this.destination = new FakeNode(this, 'destination'); }
  createGain() { return new FakeNode(this, 'gain'); }
  createOscillator() { return new FakeNode(this, 'oscillator'); }
  createBiquadFilter() { return new FakeNode(this, 'filter'); }
  createStereoPanner() { return new FakeNode(this, 'panner'); }
  createDynamicsCompressor() { return new FakeNode(this, 'compressor'); }
  createBufferSource() { return new FakeNode(this, 'bufferSource'); }
  createBuffer(channels, length, sampleRate) {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return { numberOfChannels: channels, length, sampleRate, duration: length / sampleRate, getChannelData: (i) => data[i] };
  }
}
/** Does audio from `node` reach the destination (following connections, including into AudioParams' owners)? */
function reaches(node, destination, seen = new Set()) {
  if (node === destination) return true;
  if (seen.has(node)) return false;
  seen.add(node);
  return node.outputs.some((o) => o instanceof FakeNode && reaches(o, destination, seen));
}

test('pure helpers', () => {
  assert.equal(noteToFrequency(69), 440);
  assert.ok(Math.abs(noteToFrequency(60) - 261.6256) < 0.001);
  assert.equal(noteToFrequency(81), 880);
  assert.equal(velocityToGain(0), 0);
  assert.equal(velocityToGain(127), 1);
  assert.ok(velocityToGain(64) < velocityToGain(100));
  assert.equal(pitchBendToSemitones(0, 0x40), 0);
  assert.equal(pitchBendToSemitones(0, 0), -2);
  assert.ok(Math.abs(pitchBendToSemitones(0x7f, 0x7f) - 2) < 0.001);
  assert.equal(programFamily(0), 0);
  assert.equal(programFamily(19), 2);
  assert.equal(programFamily(127), 15);
  assert.equal(FAMILY_NAMES.length, 16);
  assert.equal(new Set(FAMILY_NAMES).size, 16);
  assert.equal(getPatch(48).name, 'ensemble');
  for (let program = 0; program < 128; program++) {
    const patch = getPatch(program);
    assert.ok(patch.oscillators.length >= 1 && patch.attack > 0 && patch.release > 0 && patch.gain > 0 && patch.sustain >= 0 && patch.sustain <= 1);
  }
  assert.equal(MT32_TO_GM.length, 128);
  assert.ok(MT32_TO_GM.every((p) => Number.isInteger(p) && p >= 0 && p < 128));
  for (let note = 0; note < 128; note++) {
    const drum = getDrum(note);
    assert.ok(['tone', 'noise', 'snare'].includes(drum.kind) && drum.decay > 0 && drum.gain > 0);
  }
  assert.equal(getDrum(36).kind, 'tone');
  assert.equal(getDrum(38).kind, 'snare');
  assert.equal(getDrum(42).kind, 'noise');
});

test('note on builds a voice at the right pitch, routed to the destination, and note off releases it', () => {
  const ctx = new FakeContext();
  const synth = new Synth(ctx);
  const before = ctx.nodes.length;
  synth.send(0xc0, 19); // organ: four sine partials
  synth.send(0x90, 69, 100, 1.5);
  const created = ctx.nodes.slice(before);
  const oscillators = created.filter((n) => n.kind === 'oscillator');
  assert.deepEqual(oscillators.map((o) => o.frequency.events[0].value), [440, 880, 1320, 220]);
  for (const osc of oscillators) {
    assert.equal(osc.startTime, 1.5);
    assert.equal(osc.stopTime, null);
    assert.ok(reaches(osc, ctx.destination), 'oscillator is connected through to the output');
  }
  // Envelope: silent at the start, rising to a velocity dependent peak, then settling at the sustain level.
  const envelope = created.find((n) => n.kind === 'gain' && n.gain.events.some((e) => e.type === 'target'));
  assert.equal(envelope.gain.value, 0);
  assert.deepEqual(envelope.gain.events[0], { type: 'set', value: 0, time: 1.5 });
  const peak = envelope.gain.events[1].value;
  assert.ok(Math.abs(peak - velocityToGain(100) * getPatch(19).gain) < 1e-9);
  assert.ok(envelope.gain.events[2].value < peak);
  assert.equal(synth.activeVoices.length, 1);

  synth.send(0x80, 69, 0, 2.5);
  const last = envelope.gain.events.at(-1);
  assert.deepEqual([last.type, last.value, last.time], ['target', 0, 2.5]);
  for (const osc of oscillators) assert.ok(osc.stopTime > 2.5 && osc.stopTime < 3.5);
  // When the browser reports the oscillator ended, the voice is forgotten.
  oscillators.at(-1).onended();
  assert.equal(synth.activeVoices.length, 0);
});

test('controllers, pitch bend, sustain pedal, velocity zero', () => {
  const ctx = new FakeContext();
  const synth = new Synth(ctx);
  const channel = synth.channels[2];
  synth.send(0xb2, 7, 127, 0);
  assert.equal(channel.gain.gain.events.at(-1).value, 1);
  synth.send(0xb2, 7, 0, 0.5);
  assert.equal(channel.gain.gain.events.at(-1).value, 0);
  synth.send(0xb2, 10, 127, 0);
  assert.equal(channel.panner.pan.events.at(-1).value, 1);
  synth.send(0xb2, 10, 0, 0);
  assert.equal(channel.panner.pan.events.at(-1).value, -1);
  synth.send(0xb2, 0x4b, 3, 0); // SCI voice mapping: ignored
  synth.send(0xb2, 7, 100, 0);

  const mark = ctx.nodes.length;
  synth.send(0x92, 60, 90, 1);
  const osc = ctx.nodes.slice(mark).find((n) => n.kind === 'oscillator' && n.frequency.events[0].value > 261 && n.frequency.events[0].value < 262);
  synth.send(0xe2, 0x7f, 0x7f, 1.2); // full bend up: +2 semitones = 200 cents
  assert.ok(Math.abs(osc.detune.events.at(-1).value - 200) < 0.1);
  // A note started while bent starts bent.
  const mark2 = ctx.nodes.length;
  synth.send(0x92, 64, 90, 1.3);
  const bent = ctx.nodes.slice(mark2).find((n) => n.kind === 'oscillator');
  assert.ok(Math.abs(bent.detune.events[0].value - 200) < 0.1);

  // Sustain pedal holds released notes until it comes up; note on with velocity 0 is a note off.
  synth.send(0xb2, 64, 127, 1.4);
  synth.send(0x92, 60, 0, 1.5);
  assert.equal(osc.stopTime, null);
  synth.send(0xb2, 64, 0, 2);
  assert.ok(osc.stopTime > 2);
  synth.allNotesOff(3);
  assert.ok(bent.stopTime > 3);
});

test('every program and every drum can be played; percussion channel and options', () => {
  const ctx = new FakeContext();
  const synth = new Synth(ctx);
  for (let program = 0; program < 128; program++) {
    synth.send(0xc0, program);
    synth.send(0x90, 40 + (program % 40), 80, program * 0.01);
    synth.send(0x80, 40 + (program % 40), 0, program * 0.01 + 0.005);
  }
  assert.ok(synth.activeVoices.length <= 48, 'polyphony is capped');
  const mark = ctx.nodes.length;
  for (let note = 0; note < 128; note++) synth.send(0x99, note, 100, 2 + note * 0.01);
  const drumNodes = ctx.nodes.slice(mark);
  assert.ok(drumNodes.some((n) => n.kind === 'bufferSource'), 'noise drums use the noise buffer');
  for (const n of drumNodes.filter((x) => x.kind === 'oscillator' || x.kind === 'bufferSource')) {
    assert.ok(n.stopTime > n.startTime, 'drums stop on their own');
    assert.ok(reaches(n, ctx.destination));
  }
  synth.send(0x89, 36, 0, 9); // note off on drums: nothing to do
  synth.reset(10);
  assert.equal(synth.channels[0].program, 0);

  // MT-32 program map and the square wave option.
  const mapped = new Synth(ctx, { programMap: MT32_TO_GM, percussionChannel: null });
  mapped.send(0xc9, 48); // MT-32 "Str Sect 1" -> GM strings family
  let m = ctx.nodes.length;
  mapped.send(0x99, 60, 100, 0);
  assert.deepEqual(ctx.nodes.slice(m).filter((n) => n.kind === 'oscillator' && n.type === 'sawtooth').length, 2, 'channel 10 is melodic here');
  mapped.configure({ timbre: 'square' });
  m = ctx.nodes.length;
  mapped.send(0x90, 60, 100, 0);
  assert.deepEqual(ctx.nodes.slice(m).filter((n) => n.kind === 'oscillator').map((n) => n.type), ['square']);
  synth.volume = 0.5;
  assert.equal(synth.volume, 0.5);
  synth.dispose();
});

test('Web MIDI adapter', async () => {
  const sent = [];
  let cleared = 0;
  const output = { send: (message, timestamp) => sent.push({ message, timestamp }), clear: () => { cleared++; } };
  const ctx = { currentTime: 10 };
  const adapter = createMidiOutputAdapter(output, ctx);
  const now = performance.now();
  adapter.send(0x90, 60, 100, 10.5);
  adapter.send(0xc3, 12, 0, 10);
  adapter.send(0xe1, 0, 0x40, 9); // in the past: sent right away
  assert.deepEqual(sent.map((s) => s.message), [[0x90, 60, 100], [0xc3, 12], [0xe1, 0, 0x40]]);
  assert.ok(Math.abs(sent[0].timestamp - (now + 500)) < 50);
  assert.ok(Math.abs(sent[1].timestamp - now) < 50);
  assert.ok(Math.abs(sent[2].timestamp - now) < 50);
  sent.length = 0;
  adapter.allNotesOff();
  assert.equal(cleared, 1);
  assert.equal(sent.length, 32);
  assert.deepEqual(sent[0].message, [0xb0, 123, 0]);
  sent.length = 0;
  adapter.allNotesOff(10, 4);
  assert.deepEqual(sent.map((s) => s.message), [[0xb4, 123, 0], [0xb4, 64, 0]]);
  adapter.reset(10);
  // No Web MIDI under Node: an empty list, not an exception.
  assert.deepEqual(await listMidiOutputs(), []);
});
