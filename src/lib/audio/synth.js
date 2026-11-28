// A small polyphonic General-MIDI-flavoured synthesizer built from Web Audio nodes, used to audition
// SCI sound resources in the browser. It does not try to emulate an MT-32 or an AdLib card: every
// program number is mapped to one of sixteen timbre families (piano, organ, strings, brass, ...)
// and the percussion channel plays a synthetic drum kit. Melody, harmony, rhythm and dynamics come
// through; the exact instrument colours do not.
//
// The module is browser only at run time but imports cleanly anywhere: nothing touches Web Audio
// until a Synth is constructed with an AudioContext. The patch tables and helpers at the top are
// pure and unit-tested.

/** MIDI note number -> frequency in Hz (A4 = note 69 = 440 Hz). */
export function noteToFrequency(note) {
  return 440 * 2 ** ((note - 69) / 12);
}

/** Velocity (0..127) -> linear gain with a gentle curve. */
export function velocityToGain(velocity) {
  const v = Math.max(0, Math.min(127, velocity)) / 127;
  return v ** 1.5;
}

/** Pitch wheel data bytes -> semitones for a +-2 semitone bend range (0x2000 = centre). */
export function pitchBendToSemitones(lsb, msb, range = 2) {
  return (((msb << 7) | lsb) - 8192) / 8192 * range;
}

/**
 * Roland MT-32 default patch number -> closest General MIDI program (the table ScummVM uses).
 * Sierra games load their own MT-32 patches, so this is only a rough guide.
 */
export const MT32_TO_GM = Object.freeze([
  0, 1, 0, 2, 4, 4, 5, 3, 16, 17, 18, 16, 16, 19, 20, 21,
  6, 6, 6, 7, 7, 7, 8, 112, 62, 62, 63, 63, 38, 38, 39, 39,
  88, 95, 52, 98, 97, 99, 14, 54, 102, 96, 53, 102, 81, 100, 14, 80,
  48, 48, 49, 45, 41, 40, 42, 42, 43, 46, 45, 24, 25, 28, 27, 104,
  32, 32, 34, 33, 36, 37, 35, 35, 79, 73, 72, 72, 74, 75, 64, 65,
  66, 67, 71, 71, 68, 69, 70, 22, 56, 59, 57, 57, 60, 60, 58, 61,
  61, 11, 11, 98, 14, 9, 14, 13, 12, 107, 107, 77, 78, 78, 76, 76,
  47, 117, 127, 118, 118, 116, 115, 119, 115, 112, 55, 124, 123, 0, 14, 117,
]);

// Envelope times are in seconds; `sustain` is a fraction of the peak level.
// oscillators: [{ type, ratio = 1, detune = 0 (cents), gain = 1 }]
// fm: { ratio, index, decay } adds a sine modulator to the first oscillator (index in multiples of the carrier frequency)
// filter: { type, cutoff (multiple of the note frequency), q, envelope (extra multiples that decay), decay }
const FAMILIES = Object.freeze([
  { name: 'piano', oscillators: [{ type: 'triangle' }, { type: 'sine', ratio: 2, gain: 0.25 }], fm: { ratio: 1, index: 0.8, decay: 0.25 }, attack: 0.003, decay: 0.9, sustain: 0.12, release: 0.25, gain: 0.9 },
  { name: 'chromatic percussion', oscillators: [{ type: 'sine' }], fm: { ratio: 3.5, index: 2.2, decay: 0.5 }, attack: 0.002, decay: 1.1, sustain: 0, release: 0.5, gain: 0.8 },
  { name: 'organ', oscillators: [{ type: 'sine' }, { type: 'sine', ratio: 2, gain: 0.5 }, { type: 'sine', ratio: 3, gain: 0.3 }, { type: 'sine', ratio: 0.5, gain: 0.4 }], attack: 0.01, decay: 0.05, sustain: 0.95, release: 0.08, gain: 0.55 },
  { name: 'guitar', oscillators: [{ type: 'sawtooth' }], filter: { type: 'lowpass', cutoff: 3, q: 1, envelope: 5, decay: 0.18 }, attack: 0.003, decay: 0.7, sustain: 0.1, release: 0.2, gain: 1.0 },
  { name: 'bass', oscillators: [{ type: 'square', gain: 0.6 }, { type: 'sawtooth', gain: 0.6 }], filter: { type: 'lowpass', cutoff: 2.5, q: 2, envelope: 4, decay: 0.12 }, attack: 0.004, decay: 0.5, sustain: 0.45, release: 0.12, gain: 0.85 },
  { name: 'strings', oscillators: [{ type: 'sawtooth', detune: -6 }, { type: 'sawtooth', detune: 7 }], filter: { type: 'lowpass', cutoff: 5, q: 0.5 }, attack: 0.09, decay: 0.3, sustain: 0.8, release: 0.3, gain: 0.42, vibrato: 4 },
  { name: 'ensemble', oscillators: [{ type: 'sawtooth', detune: -11 }, { type: 'sawtooth', detune: 11 }, { type: 'triangle', ratio: 2, gain: 0.3 }], filter: { type: 'lowpass', cutoff: 4, q: 0.5 }, attack: 0.14, decay: 0.4, sustain: 0.8, release: 0.45, gain: 0.36 },
  { name: 'brass', oscillators: [{ type: 'sawtooth' }], filter: { type: 'lowpass', cutoff: 2, q: 1.5, envelope: 5, decay: 0.35 }, attack: 0.035, decay: 0.25, sustain: 0.75, release: 0.14, gain: 0.6 },
  { name: 'reed', oscillators: [{ type: 'square' }, { type: 'sawtooth', gain: 0.25 }], filter: { type: 'lowpass', cutoff: 5, q: 1 }, attack: 0.03, decay: 0.2, sustain: 0.8, release: 0.12, gain: 0.42, vibrato: 3 },
  { name: 'pipe', oscillators: [{ type: 'sine' }, { type: 'triangle', ratio: 2, gain: 0.12 }], attack: 0.045, decay: 0.15, sustain: 0.85, release: 0.15, gain: 0.75, vibrato: 5 },
  { name: 'synth lead', oscillators: [{ type: 'square', detune: -4 }, { type: 'sawtooth', detune: 4, gain: 0.7 }], filter: { type: 'lowpass', cutoff: 8, q: 1 }, attack: 0.008, decay: 0.2, sustain: 0.7, release: 0.12, gain: 0.38 },
  { name: 'synth pad', oscillators: [{ type: 'sawtooth', detune: -14 }, { type: 'sawtooth', detune: 14 }, { type: 'sine', ratio: 0.5, gain: 0.5 }], filter: { type: 'lowpass', cutoff: 3, q: 0.7 }, attack: 0.28, decay: 0.6, sustain: 0.75, release: 0.8, gain: 0.34 },
  { name: 'synth effects', oscillators: [{ type: 'sine' }], fm: { ratio: 1.41, index: 3, decay: 1.5 }, attack: 0.05, decay: 1.2, sustain: 0.4, release: 0.7, gain: 0.55 },
  { name: 'ethnic', oscillators: [{ type: 'triangle' }, { type: 'sawtooth', gain: 0.3 }], filter: { type: 'bandpass', cutoff: 3, q: 1.2 }, attack: 0.003, decay: 0.5, sustain: 0.08, release: 0.2, gain: 1.8 },
  { name: 'percussive', oscillators: [{ type: 'sine' }], fm: { ratio: 2.76, index: 3, decay: 0.12 }, attack: 0.002, decay: 0.3, sustain: 0, release: 0.15, gain: 0.8 },
  { name: 'sound effects', oscillators: [{ type: 'sawtooth' }], fm: { ratio: 7.1, index: 6, decay: 2 }, filter: { type: 'bandpass', cutoff: 4, q: 0.8 }, attack: 0.02, decay: 0.8, sustain: 0.3, release: 0.4, gain: 1.0 },
]);

/** A plain square wave voice, used for PC speaker / Tandy style devices. */
const SQUARE_PATCH = Object.freeze({ name: 'square', oscillators: [{ type: 'square' }], attack: 0.002, decay: 0.05, sustain: 0.9, release: 0.03, gain: 0.3 });

/** The timbre family index (0..15) of a General MIDI program number. */
export function programFamily(program) {
  return (Math.max(0, Math.min(127, program | 0)) >> 3) & 0x0f;
}

/** The patch description used for a program number. */
export function getPatch(program) {
  return FAMILIES[programFamily(program)];
}

export const FAMILY_NAMES = Object.freeze(FAMILIES.map((f) => f.name));

/** What a percussion key sounds like. `tone` drums sweep a sine, `noise` drums filter white noise. */
export function getDrum(note) {
  switch (note) {
    case 35: case 36: return { kind: 'tone', from: 150, to: 45, decay: 0.22, gain: 1.0 };
    case 37: return { kind: 'noise', filter: 'bandpass', frequency: 1800, q: 3, decay: 0.04, gain: 0.5 };
    case 38: case 40: return { kind: 'snare', frequency: 190, decay: 0.16, gain: 0.7 };
    case 39: return { kind: 'noise', filter: 'bandpass', frequency: 1200, q: 1.5, decay: 0.09, gain: 0.6 };
    case 41: case 43: return { kind: 'tone', from: 130, to: 70, decay: 0.28, gain: 0.8 };
    case 45: case 47: return { kind: 'tone', from: 190, to: 110, decay: 0.26, gain: 0.8 };
    case 48: case 50: return { kind: 'tone', from: 280, to: 170, decay: 0.24, gain: 0.8 };
    case 42: case 44: return { kind: 'noise', filter: 'highpass', frequency: 7000, q: 0.7, decay: 0.045, gain: 0.35 };
    case 46: return { kind: 'noise', filter: 'highpass', frequency: 6500, q: 0.7, decay: 0.3, gain: 0.35 };
    case 49: case 52: case 55: case 57: return { kind: 'noise', filter: 'highpass', frequency: 5000, q: 0.5, decay: 0.9, gain: 0.4 };
    case 51: case 53: case 59: return { kind: 'noise', filter: 'bandpass', frequency: 8000, q: 2, decay: 0.5, gain: 0.3 };
    case 54: case 69: case 70: return { kind: 'noise', filter: 'highpass', frequency: 8500, q: 1, decay: 0.12, gain: 0.3 };
    case 56: return { kind: 'tone', from: 560, to: 540, decay: 0.18, gain: 0.45, type: 'square' };
    case 60: case 62: return { kind: 'tone', from: 420, to: 380, decay: 0.1, gain: 0.6 };
    case 61: case 63: case 64: return { kind: 'tone', from: 300, to: 250, decay: 0.14, gain: 0.6 };
    case 75: case 76: case 77: return { kind: 'tone', from: 1400, to: 1300, decay: 0.05, gain: 0.5, type: 'triangle' };
    default:
      if (note < 35) return { kind: 'tone', from: 120, to: 50, decay: 0.2, gain: 0.8 };
      return { kind: 'noise', filter: 'bandpass', frequency: 2500 + (note - 60) * 120, q: 2, decay: 0.08, gain: 0.35 };
  }
}

const MAX_VOICES = 48;

class ChannelState {
  constructor(ctx, destination) {
    this.program = 0;
    this.volume = 100;
    this.expression = 127;
    this.pan = 64;
    this.bend = 0; // semitones
    this.sustain = false;
    this.voices = new Map(); // note -> voice[]
    this.sustained = [];
    this.gain = ctx.createGain();
    this.panner = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (this.panner) {
      this.gain.connect(this.panner);
      this.panner.connect(destination);
    } else {
      this.gain.connect(destination);
    }
    this.gain.gain.value = this.level();
  }

  level() {
    return ((this.volume / 127) * (this.expression / 127)) ** 1.3;
  }
}

/**
 * Web Audio synthesizer with a MIDI-style interface.
 *
 * const synth = new Synth(audioContext);
 * synth.send(0x90, 60, 100, audioContext.currentTime + 0.1);   // note on, scheduled sample-accurately
 */
export class Synth {
  /**
   * @param {AudioContext} audioContext
   * @param {{ destination?: AudioNode, percussionChannel?: number|null, programMap?: number[]|null, timbre?: 'gm'|'square' }} [options]
   *   percussionChannel  MIDI channel (0-based) that plays the drum kit; null for none (default 9)
   *   programMap         128 entries translating program numbers before the timbre lookup (e.g. MT32_TO_GM)
   *   timbre             'square' plays every program as a plain square wave (PC speaker / Tandy feel)
   */
  constructor(audioContext, options = {}) {
    this.ctx = audioContext;
    this.percussionChannel = options.percussionChannel === undefined ? 9 : options.percussionChannel;
    this.programMap = options.programMap ?? null;
    this.timbre = options.timbre ?? 'gm';
    this.master = audioContext.createGain();
    this.master.gain.value = 0.5;
    // A compressor keeps dense passages from clipping.
    this.compressor = audioContext.createDynamicsCompressor ? audioContext.createDynamicsCompressor() : null;
    if (this.compressor) {
      this.master.connect(this.compressor);
      this.compressor.connect(options.destination ?? audioContext.destination);
    } else {
      this.master.connect(options.destination ?? audioContext.destination);
    }
    this.channels = [];
    for (let i = 0; i < 16; i++) this.channels.push(new ChannelState(audioContext, this.master));
    this.activeVoices = [];
    this._noise = null;
  }

  /** Master volume, 0..1. */
  get volume() { return this.master.gain.value * 2; }
  set volume(v) { this.master.gain.value = Math.max(0, Math.min(1, v)) / 2; }

  /** Changes how program numbers are interpreted (see the constructor options). */
  configure({ percussionChannel, programMap, timbre } = {}) {
    if (percussionChannel !== undefined) this.percussionChannel = percussionChannel;
    if (programMap !== undefined) this.programMap = programMap;
    if (timbre !== undefined) this.timbre = timbre;
  }

  /**
   * Handles one MIDI channel message.
   * @param {number} status status byte (command | channel)
   * @param {number} data1
   * @param {number} data2
   * @param {number} [time] AudioContext time at which it takes effect (default: now)
   */
  send(status, data1, data2 = 0, time = this.ctx.currentTime) {
    const channel = status & 0x0f;
    switch (status & 0xf0) {
      case 0x80: this.noteOff(channel, data1, time); break;
      case 0x90:
        if (data2 > 0) this.noteOn(channel, data1, data2, time);
        else this.noteOff(channel, data1, time);
        break;
      case 0xb0: this.controlChange(channel, data1, data2, time); break;
      case 0xc0: this.programChange(channel, data1); break;
      case 0xe0: this.pitchBend(channel, data1, data2, time); break;
      default: break; // key pressure, channel pressure, system messages: ignored
    }
  }

  programChange(channel, program) {
    this.channels[channel].program = program & 0x7f;
  }

  controlChange(channel, controller, value, time = this.ctx.currentTime) {
    const ch = this.channels[channel];
    switch (controller) {
      case 7:
        ch.volume = value;
        ch.gain.gain.setTargetAtTime(ch.level(), time, 0.01);
        break;
      case 11:
        ch.expression = value;
        ch.gain.gain.setTargetAtTime(ch.level(), time, 0.01);
        break;
      case 10:
        ch.pan = value;
        if (ch.panner) ch.panner.pan.setTargetAtTime(Math.max(-1, Math.min(1, (value - 64) / 63)), time, 0.01);
        break;
      case 64:
        ch.sustain = value >= 64;
        if (!ch.sustain) {
          for (const voice of ch.sustained) this._release(voice, time);
          ch.sustained = [];
        }
        break;
      case 120: // all sound off
      case 123: // all notes off
        this.allNotesOff(time, channel);
        break;
      case 121: // reset controllers
        ch.expression = 127;
        ch.sustain = false;
        this.pitchBend(channel, 0, 0x40, time);
        ch.gain.gain.setTargetAtTime(ch.level(), time, 0.01);
        break;
      default: break; // SCI specific controllers (voices, reverb, cues, ...) mean nothing here
    }
  }

  pitchBend(channel, lsb, msb, time = this.ctx.currentTime) {
    const ch = this.channels[channel];
    ch.bend = pitchBendToSemitones(lsb, msb);
    for (const list of ch.voices.values()) {
      for (const voice of list) this._applyBend(voice, ch.bend, time);
    }
    for (const voice of ch.sustained) this._applyBend(voice, ch.bend, time);
  }

  noteOn(channel, note, velocity, time = this.ctx.currentTime) {
    if (channel === this.percussionChannel) {
      this._drum(channel, note, velocity, time);
      return;
    }
    const ch = this.channels[channel];
    // Re-striking a sounding note releases the old voice first.
    const existing = ch.voices.get(note);
    if (existing) {
      for (const voice of existing) this._release(voice, time);
      ch.voices.delete(note);
    }
    let program = ch.program;
    if (this.programMap) program = this.programMap[program] ?? program;
    const patch = this.timbre === 'square' ? SQUARE_PATCH : getPatch(program);
    const voice = this._startVoice(ch, patch, note, velocity, time);
    ch.voices.set(note, [voice]);
  }

  noteOff(channel, note, time = this.ctx.currentTime) {
    if (channel === this.percussionChannel) return; // drums ring out on their own
    const ch = this.channels[channel];
    const list = ch.voices.get(note);
    if (!list) return;
    ch.voices.delete(note);
    for (const voice of list) {
      if (ch.sustain) ch.sustained.push(voice);
      else this._release(voice, time);
    }
  }

  /** Releases every sounding note (on one channel, or on all of them). */
  allNotesOff(time = this.ctx.currentTime, channel = null) {
    const targets = channel === null ? this.channels : [this.channels[channel]];
    for (const ch of targets) {
      for (const list of ch.voices.values()) for (const voice of list) this._release(voice, time, 0.03);
      for (const voice of ch.sustained) this._release(voice, time, 0.03);
      ch.voices.clear();
      ch.sustained = [];
    }
    if (channel === null) {
      // Also cut voices that are only scheduled so far (drums, notes queued ahead of time).
      for (const voice of this.activeVoices) this._release(voice, time, 0.03);
    }
  }

  /** Back to power-on state: silence, programs 0, controllers at their defaults. */
  reset(time = this.ctx.currentTime) {
    this.allNotesOff(time);
    for (const ch of this.channels) {
      ch.program = 0;
      ch.volume = 100;
      ch.expression = 127;
      ch.pan = 64;
      ch.bend = 0;
      ch.sustain = false;
      ch.gain.gain.cancelScheduledValues(time);
      ch.gain.gain.setTargetAtTime(ch.level(), time, 0.005);
      if (ch.panner) {
        ch.panner.pan.cancelScheduledValues(time);
        ch.panner.pan.setTargetAtTime(0, time, 0.005);
      }
    }
  }

  /** Disconnects from the destination. The synth cannot be used afterwards. */
  dispose() {
    this.allNotesOff();
    (this.compressor ?? this.master).disconnect();
  }

  // ---- internals -----------------------------------------------------------------------------

  _noiseBuffer() {
    if (!this._noise) {
      const length = this.ctx.sampleRate;
      this._noise = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
      const data = this._noise.getChannelData(0);
      // Deterministic noise (a small LCG) keeps renders reproducible.
      let seed = 22222;
      for (let i = 0; i < length; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        data[i] = (seed / 0x40000000) - 1;
      }
    }
    return this._noise;
  }

  _track(voice, time) {
    this.activeVoices.push(voice);
    if (this.activeVoices.length > MAX_VOICES) {
      // Steal the oldest voice at the moment the new one starts (events are scheduled ahead of time,
      // so "now" could be before the stolen voice has even begun).
      const oldest = this.activeVoices.shift();
      this._release(oldest, time, 0.02);
    }
    const last = voice.sources[voice.sources.length - 1];
    last.onended = () => {
      const at = this.activeVoices.indexOf(voice);
      if (at >= 0) this.activeVoices.splice(at, 1);
      try { voice.output.disconnect(); } catch { /* already gone */ }
    };
  }

  _startVoice(ch, patch, note, velocity, time) {
    const ctx = this.ctx;
    const frequency = noteToFrequency(note);
    const peak = velocityToGain(velocity) * patch.gain;
    const envelope = ctx.createGain();
    envelope.gain.value = 0; // stays silent if its automation gets cancelled before it starts
    envelope.gain.setValueAtTime(0, time);
    envelope.gain.setTargetAtTime(peak, time, Math.max(0.001, patch.attack / 3));
    envelope.gain.setTargetAtTime(peak * patch.sustain, time + patch.attack, Math.max(0.005, patch.decay / 3));

    let input = envelope;
    if (patch.filter) {
      const filter = ctx.createBiquadFilter();
      filter.type = patch.filter.type;
      filter.Q.value = patch.filter.q ?? 1;
      const base = Math.min(18000, frequency * patch.filter.cutoff);
      if (patch.filter.envelope) {
        filter.frequency.setValueAtTime(Math.min(18000, base + frequency * patch.filter.envelope), time);
        filter.frequency.setTargetAtTime(base, time, patch.filter.decay / 2);
      } else {
        filter.frequency.setValueAtTime(base, time);
      }
      filter.connect(envelope);
      input = filter;
    }

    const sources = [];
    const pitched = [];
    patch.oscillators.forEach((spec, index) => {
      const osc = ctx.createOscillator();
      osc.type = spec.type;
      osc.frequency.setValueAtTime(frequency * (spec.ratio ?? 1), time);
      osc.detune.setValueAtTime((spec.detune ?? 0) + ch.bend * 100, time);
      const level = ctx.createGain();
      level.gain.value = spec.gain ?? 1;
      osc.connect(level);
      level.connect(input);
      if (index === 0 && patch.fm) {
        // Simple two operator FM: a decaying sine modulating the carrier's frequency.
        const modulator = ctx.createOscillator();
        modulator.frequency.setValueAtTime(frequency * patch.fm.ratio, time);
        modulator.detune.setValueAtTime(ch.bend * 100, time);
        const depth = ctx.createGain();
        depth.gain.setValueAtTime(frequency * patch.fm.index, time);
        depth.gain.setTargetAtTime(frequency * patch.fm.index * 0.15, time, patch.fm.decay);
        modulator.connect(depth);
        depth.connect(osc.frequency);
        modulator.start(time);
        sources.push(modulator);
        pitched.push({ node: modulator, detune: 0 });
      }
      if (patch.vibrato) {
        const lfo = ctx.createOscillator();
        lfo.frequency.value = 5.2;
        const depth = ctx.createGain();
        depth.gain.setValueAtTime(0, time);
        depth.gain.setTargetAtTime(patch.vibrato * 2.5, time + 0.25, 0.2); // cents, fading in
        lfo.connect(depth);
        depth.connect(osc.detune);
        lfo.start(time);
        sources.push(lfo);
      }
      osc.start(time);
      sources.push(osc);
      pitched.push({ node: osc, detune: spec.detune ?? 0 });
    });

    envelope.connect(ch.gain);
    const voice = { output: envelope, envelope, sources, pitched, release: patch.release, released: false };
    this._track(voice, time);
    return voice;
  }

  _applyBend(voice, semitones, time) {
    if (!voice.pitched) return;
    for (const p of voice.pitched) p.node.detune.setTargetAtTime(p.detune + semitones * 100, time, 0.005);
  }

  _release(voice, time, releaseTime) {
    if (voice.released) return;
    voice.released = true;
    const release = Math.max(0.01, releaseTime ?? voice.release ?? 0.1);
    const t = Math.max(time, this.ctx.currentTime);
    voice.envelope.gain.cancelScheduledValues(t);
    voice.envelope.gain.setTargetAtTime(0, t, release / 3);
    for (const source of voice.sources) {
      try { source.stop(t + release * 2); } catch { /* not started / already stopped */ }
    }
  }

  _drum(channel, note, velocity, time) {
    const ctx = this.ctx;
    const drum = getDrum(note);
    const ch = this.channels[channel];
    const peak = velocityToGain(velocity) * drum.gain;
    const envelope = ctx.createGain();
    envelope.gain.value = 0;
    envelope.gain.setValueAtTime(peak, time);
    envelope.gain.setTargetAtTime(0, time, drum.decay / 2.5);
    envelope.connect(ch.gain);
    const sources = [];
    const stopAt = time + drum.decay * 3 + 0.05;

    const addNoise = (filterType, frequency, q, level = 1) => {
      const source = ctx.createBufferSource();
      source.buffer = this._noiseBuffer();
      source.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = filterType;
      filter.frequency.value = Math.max(100, Math.min(16000, frequency));
      filter.Q.value = q;
      const gain = ctx.createGain();
      gain.gain.value = level;
      source.connect(filter);
      filter.connect(gain);
      gain.connect(envelope);
      source.start(time, (note * 0.0137) % 0.9);
      source.stop(stopAt);
      sources.push(source);
    };
    const addTone = (from, to, type = 'sine', level = 1) => {
      const osc = ctx.createOscillator();
      osc.type = type;
      osc.frequency.setValueAtTime(from, time);
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), time + drum.decay);
      const gain = ctx.createGain();
      gain.gain.value = level;
      osc.connect(gain);
      gain.connect(envelope);
      osc.start(time);
      osc.stop(stopAt);
      sources.push(osc);
    };

    if (drum.kind === 'tone') addTone(drum.from, drum.to, drum.type);
    else if (drum.kind === 'snare') {
      addTone(drum.frequency, drum.frequency * 0.6, 'triangle', 0.6);
      addNoise('highpass', 1500, 0.7, 0.9);
    } else addNoise(drum.filter, drum.frequency, drum.q);

    const voice = { output: envelope, envelope, sources, pitched: null, release: 0.03, released: false };
    this._track(voice, time);
  }
}

/**
 * Wraps a Web MIDI output so it can stand in for a Synth: the same send() / allNotesOff() / reset()
 * interface, with AudioContext times converted to MIDI timestamps.
 * @param {MIDIOutput} midiOutput from navigator.requestMIDIAccess()
 * @param {AudioContext} audioContext the clock the player schedules against
 */
export function createMidiOutputAdapter(midiOutput, audioContext) {
  const toTimestamp = (time) => {
    const now = globalThis.performance ? globalThis.performance.now() : Date.now();
    if (time === undefined) return now;
    return now + Math.max(0, time - audioContext.currentTime) * 1000;
  };
  return {
    midiOutput,
    send(status, data1, data2 = 0, time) {
      const command = status & 0xf0;
      const message = command === 0xc0 || command === 0xd0 ? [status, data1] : [status, data1, data2];
      midiOutput.send(message, toTimestamp(time));
    },
    allNotesOff(time, channel = null) {
      if (time === undefined && midiOutput.clear) midiOutput.clear(); // drop what is still queued
      const stamp = toTimestamp(time);
      for (let ch = 0; ch < 16; ch++) {
        if (channel !== null && ch !== channel) continue;
        midiOutput.send([0xb0 | ch, 123, 0], stamp);
        midiOutput.send([0xb0 | ch, 64, 0], stamp);
      }
    },
    reset(time) {
      this.allNotesOff(time);
      const stamp = toTimestamp(time);
      for (let ch = 0; ch < 16; ch++) {
        midiOutput.send([0xb0 | ch, 121, 0], stamp);
        midiOutput.send([0xe0 | ch, 0, 0x40], stamp);
      }
    },
    configure() {},
    dispose() {},
  };
}

/**
 * Lists the MIDI outputs the browser offers (asks the user for permission the first time).
 * @returns {Promise<MIDIOutput[]>} empty when Web MIDI is unavailable or permission is denied
 */
export async function listMidiOutputs() {
  const nav = globalThis.navigator;
  if (!nav || typeof nav.requestMIDIAccess !== 'function') return [];
  try {
    const access = await nav.requestMIDIAccess();
    return [...access.outputs.values()];
  } catch {
    return [];
  }
}
