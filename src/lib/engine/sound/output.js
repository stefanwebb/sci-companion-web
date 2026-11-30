// The way out of the sound engine: a mixer that the engine clock drives, and outputs that take what it
// renders to an audio device (or nowhere).
//
//   SoundMixer    the stand-in for ScummVM's Audio::Mixer: the synth driver's music plus the playing digital
//                 samples. Everything advances in engine ticks (1/60 s), never by a real clock: the position
//                 of a sample that scripts poll is the number of ticks it has played, with or without a device.
//   NullOutput    headless: renders nothing, the mixer only counts ticks.
//   BufferOutput  renders every tick into Float32Array chunks handed to a callback (offline rendering, tests).
//   AudioOutput   plays through a Web Audio AudioContext supplied by the host.
//
// Nothing here touches a browser global when the module is imported; AudioOutput looks them up when used.
//
// Each engine tick `output.tick(mixer)` renders exactly sampleRate/60 seconds of sound (a remainder counter
// spreads sample rates that 60 does not divide, so there is no drift) and queues it to the device.

/** Kinds of sound, each with its own volume (ScummVM's Audio::Mixer::SoundType). */
export const SoundType = Object.freeze({ Plain: 0, Music: 1, SFX: 2, Speech: 3 });

export const kMaxChannelVolume = 255;

const TICKS_PER_SECOND = 60;

/**
 * A digital sample to play.
 * @typedef {object} SampleStream
 * @property {Uint8Array|Int16Array|Float32Array} data mono PCM: unsigned 8-bit, signed 16-bit, or float -1..1
 * @property {number} rate samples per second
 */

/**
 * Makes a SampleStream of mono PCM data; interleaved stereo is mixed down.
 * @param {Uint8Array|Int16Array|Float32Array} data
 * @param {number} rate
 * @param {boolean} [stereo]
 * @returns {SampleStream}
 */
export function makeSampleStream(data, rate, stereo = false) {
  if (stereo) {
    const frames = data.length >> 1;
    const mono = new data.constructor(frames);
    for (let i = 0; i < frames; i++) mono[i] = (data[i * 2] + data[i * 2 + 1]) / 2;
    data = mono;
  }
  return { data, rate };
}

/** Length of a stream in ticks, rounded down (the "sample length" kDoAudio returns). */
export function streamLengthInTicks(stream) {
  if (!stream || !(stream.rate > 0)) return 0;
  const msecs = Math.floor(stream.data.length * 1000 / stream.rate);
  return Math.floor(msecs * TICKS_PER_SECOND / 1000);
}

class MixerChannel {
  constructor(type, stream, loops, volume) {
    this.type = type;
    this.data = stream.data;
    this.rate = stream.rate;
    this.length = stream.data.length;
    /** How many times the stream plays; 0 = forever. */
    this.loops = loops;
    this.total = loops > 0 ? this.length * loops : Infinity;
    this.volume = volume;
    this.paused = false;
    /** Ticks played so far. The position in the stream is ticks * rate / 60 samples. */
    this.ticks = 0;
    if (this.data instanceof Uint8Array) {
      this.bias = 128;
      this.scale = 1 / 128;
    } else if (this.data instanceof Int16Array) {
      this.bias = 0;
      this.scale = 1 / 32768;
    } else {
      this.bias = 0;
      this.scale = 1;
    }
  }

  get position() { return this.ticks * this.rate / TICKS_PER_SECOND; }
  get ended() { return !(this.rate > 0) || this.length === 0 || this.position >= this.total; }
}

export class SoundMixer {
  constructor() {
    /** @type {Map<number, MixerChannel>} */
    this._channels = new Map();
    this._nextHandle = 1;
    this._typeVolume = [kMaxChannelVolume, kMaxChannelVolume, kMaxChannelVolume, kMaxChannelVolume];
    /** @type {import('./drivers/mididriver.js').MidiPlayer|null} the synth whose music is mixed in */
    this._synth = null;
    this._tmp = new Int16Array(1024);
    /** Ticks rendered or skipped so far. */
    this.ticks = 0;
  }

  /** @param {import('./drivers/mididriver.js').MidiPlayer|null} driver */
  setSynth(driver) { this._synth = driver; }
  getSynth() { return this._synth; }

  /**
   * Starts a digital sample.
   * @param {number} type a SoundType
   * @param {SampleStream} stream
   * @param {{ loops?: number, volume?: number, startTicks?: number }} [options] loops: times to play
   *   (0 = forever); volume 0..255; startTicks: start that many ticks into the sample (a restored game)
   * @returns {number} a handle (never 0)
   */
  playStream(type, stream, { loops = 1, volume = kMaxChannelVolume, startTicks = 0 } = {}) {
    const handle = this._nextHandle++;
    const channel = new MixerChannel(type, stream, loops, volume);
    channel.ticks = Math.max(0, startTicks | 0);
    if (!channel.ended) this._channels.set(handle, channel);
    return handle;
  }

  isHandlePaused(handle) { return !!this._channels.get(handle)?.paused; }

  stopHandle(handle) { this._channels.delete(handle); }

  stopAll() { this._channels.clear(); }

  pauseHandle(handle, paused) {
    const ch = this._channels.get(handle);
    if (ch) ch.paused = !!paused;
  }

  /** Whether the sample is still there (playing or paused). */
  isSoundHandleActive(handle) { return this._channels.has(handle); }

  /** Ticks (1/60 s) the sample has played; 0 for a sample that is gone. */
  getSoundElapsedTicks(handle) {
    const ch = this._channels.get(handle);
    return ch ? ch.ticks : 0;
  }

  /** Milliseconds the sample has played. */
  getSoundElapsedTime(handle) {
    return Math.floor(this.getSoundElapsedTicks(handle) * 1000 / TICKS_PER_SECOND);
  }

  /** How many times a looping sample has played through. */
  getCompleteIterations(handle) {
    const ch = this._channels.get(handle);
    return ch && ch.length ? Math.floor(ch.position / ch.length) : 0;
  }

  /** @param {number} volume 0..255 */
  setChannelVolume(handle, volume) {
    const ch = this._channels.get(handle);
    if (ch) ch.volume = Math.max(0, Math.min(kMaxChannelVolume, volume));
  }

  /** @param {number} type a SoundType @param {number} volume 0..255 */
  setVolumeForSoundType(type, volume) {
    this._typeVolume[type] = Math.max(0, Math.min(kMaxChannelVolume, volume));
  }

  getVolumeForSoundType(type) { return this._typeVolume[type]; }

  /** Number of samples still there. */
  get activeChannels() { return this._channels.size; }

  _advance() {
    this.ticks++;
    for (const [handle, ch] of this._channels) {
      if (ch.paused) continue;
      ch.ticks++;
      if (ch.ended) this._channels.delete(handle);
    }
  }

  /** Lets one tick pass without rendering anything. */
  skipTick() {
    this._advance();
  }

  /**
   * Renders one tick: `n` samples of the synth's music with the playing samples mixed in, clipped to -1..1.
   * @param {Float32Array} out
   * @param {number} n
   */
  renderTick(out, n) {
    const synth = this._synth;
    if (synth && n > 0) {
      if (this._tmp.length < n) this._tmp = new Int16Array(n);
      const tmp = this._tmp;
      synth.generateSamples(tmp, n);
      const g = this._typeVolume[SoundType.Music] / kMaxChannelVolume / 32768;
      for (let i = 0; i < n; i++) out[i] = tmp[i] * g;
    } else {
      out.fill(0, 0, n);
    }

    for (const ch of this._channels.values()) {
      if (ch.paused || n <= 0) continue;
      const gain = (ch.volume / kMaxChannelVolume) * (this._typeVolume[ch.type] / kMaxChannelVolume) * ch.scale;
      if (gain === 0) continue;
      const { data, length, bias, total } = ch;
      const step = ch.rate / TICKS_PER_SECOND / n;
      let p = ch.position;
      for (let i = 0; i < n; i++, p += step) {
        if (p >= total) break;
        const ip = Math.floor(p);
        const i0 = ip % length;
        const a = data[i0] - bias;
        // interpolate towards the next sample (the first one again when the stream loops on)
        const i1 = i0 + 1 < length ? i0 + 1 : (ip + 1 < total ? 0 : i0);
        out[i] += (a + (data[i1] - bias - a) * (p - ip)) * gain;
      }
    }

    for (let i = 0; i < n; i++) {
      const v = out[i];
      if (v > 1) out[i] = 1;
      else if (v < -1) out[i] = -1;
    }

    this._advance();
  }
}

/** What all outputs share: the sample rate, the per-tick sample count, master volume and mute. */
class OutputBase {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this._remainder = 0;
    this._volume = 1;
    this._muted = false;
  }

  /** Number of samples of the next tick: sampleRate/60, spreading the remainder so that nothing drifts. */
  _nextCount() {
    const exact = this.sampleRate / TICKS_PER_SECOND;
    let n = Math.floor(exact);
    this._remainder += exact - n;
    if (this._remainder >= 1 - 1e-9) {
      n++;
      this._remainder -= 1;
    }
    return n;
  }

  /** @param {number} volume 0..1 */
  setMasterVolume(volume) {
    this._volume = Math.max(0, Math.min(1, Number(volume) || 0));
    this._applyGain();
  }

  getMasterVolume() { return this._volume; }

  setMuted(muted) {
    this._muted = !!muted;
    this._applyGain();
  }

  isMuted() { return this._muted; }

  get gain() { return this._muted ? 0 : this._volume; }

  _applyGain() {}

  /**
   * One engine tick has passed.
   * @param {SoundMixer} mixer
   */
  tick(mixer) { mixer.skipTick(); }

  /** Resumes the device after a user gesture (nothing to do for outputs without one). */
  resume() { return Promise.resolve(); }

  dispose() {}
}

/** No device: nothing is rendered, the samples' positions still advance with the engine clock. */
export class NullOutput extends OutputBase {
  /** @param {{ sampleRate?: number }} [options] */
  constructor({ sampleRate = 44100 } = {}) {
    super(sampleRate);
  }
}

/** Renders every tick and hands the samples to a callback. */
export class BufferOutput extends OutputBase {
  /**
   * @param {{ sampleRate?: number, onChunk?: (samples: Float32Array) => void, keep?: boolean }} [options]
   *   keep: collect the chunks in `chunks` (see take())
   */
  constructor({ sampleRate = 44100, onChunk = null, keep = false } = {}) {
    super(sampleRate);
    this.onChunk = onChunk;
    this.keep = keep;
    /** @type {Float32Array[]} */
    this.chunks = [];
  }

  tick(mixer) {
    const n = this._nextCount();
    const chunk = new Float32Array(n);
    mixer.renderTick(chunk, n);
    const g = this.gain;
    if (g !== 1) for (let i = 0; i < n; i++) chunk[i] *= g;
    if (this.keep) this.chunks.push(chunk);
    if (this.onChunk) this.onChunk(chunk);
  }

  /** Everything collected so far as one array; empties the collection. */
  take() {
    let total = 0;
    for (const c of this.chunks) total += c.length;
    const all = new Float32Array(total);
    let pos = 0;
    for (const c of this.chunks) {
      all.set(c, pos);
      pos += c.length;
    }
    this.chunks = [];
    return all;
  }
}

const WORKLET_NAME = 'sci-engine-output';

// The AudioWorklet side of AudioOutput (exported so it can be tested outside a browser). It plays the chunks
// the engine posts from a ring buffer:
//  - starts once `target` samples are waiting (the fixed latency);
//  - follows the engine clock by nudging its read speed by at most half a percent, since the engine's 60 Hz
//    and the sound card's clock are never exactly the same;
//  - when the buffer runs dry (the engine stalled) it goes silent and waits for `target` samples again;
//  - when more than `max` samples wait (the engine caught up in a burst), or the buffer stays more than
//    half way from `target` to `max` for a second or two, it skips ahead to `target`;
//  - every such break is bridged by a short decaying offset instead of a step, so nothing clicks.
export const AUDIO_WORKLET_SOURCE = `
class SciEngineOutput extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.target = o.targetSamples || 4096;
    this.max = o.maxSamples || this.target * 3;
    this.size = 1;
    while (this.size < this.max * 2 + 16384) this.size *= 2;
    this.buf = new Float32Array(this.size);
    this.w = 0;
    this.r = 0;
    this.started = false;
    this.jump = false;
    this.last = 0;
    this.dc = 0;
    this.avg = this.target;
    this.underruns = 0;
    this.resyncs = 0;
    this.blocks = 0;
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'chunk') this.push(d.samples);
      else if (d.type === 'reset') {
        this.r = this.w;
        if (this.started) this.dc = this.last;
        this.started = false;
      }
    };
  }

  push(s) {
    const buf = this.buf;
    const size = this.size;
    const w = this.w;
    for (let i = 0; i < s.length; i++) buf[(w + i) % size] = s[i];
    this.w = w + s.length;
    // never let the writer lap the reader
    if (this.w - this.r > size - 4096) this.skip();
  }

  skip() {
    this.r = this.w - this.target;
    this.jump = true;
    this.avg = this.target;
    this.resyncs++;
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const ch0 = out[0];
    if (!ch0) return true;
    const n = ch0.length;
    const buf = this.buf;
    const size = this.size;
    const w = this.w;
    if (w - this.r > this.max) this.skip();
    let r = this.r;
    let last = this.last;
    let dc = this.dc;
    const fill = w - r;
    if (!this.started && fill >= this.target) {
      this.started = true;
      this.jump = true;
      this.avg = fill;
    }
    let i = 0;
    if (this.started) {
      this.avg += (fill - this.avg) * 0.002;
      if (this.avg > this.target + (this.max - this.target) * 0.5) {
        this.skip();
        r = this.r;
      }
      let ratio = 1 + ((this.avg - this.target) / sampleRate) * 0.1;
      if (ratio > 1.005) ratio = 1.005;
      else if (ratio < 0.995) ratio = 0.995;
      for (; i < n; i++) {
        const ip = Math.floor(r);
        if (ip + 1 >= w) break;
        const a = buf[ip % size];
        const s = a + (buf[(ip + 1) % size] - a) * (r - ip);
        if (this.jump) {
          dc = last - s;
          this.jump = false;
        }
        last = s + dc;
        dc *= 0.992;
        ch0[i] = last;
        r += ratio;
      }
      if (i < n) {
        this.started = false;
        this.underruns++;
        r = w;
        dc = last;
      }
    }
    for (; i < n; i++) {
      last = dc;
      dc *= 0.992;
      if (dc < 1e-6 && dc > -1e-6) dc = 0;
      ch0[i] = last;
    }
    for (let c = 1; c < out.length; c++) out[c].set(ch0);
    this.r = r;
    this.last = last;
    this.dc = dc;
    if ((++this.blocks & 255) === 0) {
      this.port.postMessage({ type: 'stats', fill: this.w - this.r, underruns: this.underruns, resyncs: this.resyncs });
    }
    return true;
  }
}
registerProcessor('${WORKLET_NAME}', SciEngineOutput);
`;

/** The processor is registered once per AudioContext, however many outputs are made on it. */
const workletModules = new WeakMap();

function loadWorkletModule(audioContext) {
  let loading = workletModules.get(audioContext);
  if (!loading) {
    const g = globalThis;
    const url = g.URL.createObjectURL(new g.Blob([AUDIO_WORKLET_SOURCE], { type: 'application/javascript' }));
    loading = audioContext.audioWorklet.addModule(url).finally(() => {
      g.URL.revokeObjectURL?.(url);
    });
    workletModules.set(audioContext, loading);
    loading.catch(() => workletModules.delete(audioContext));
  }
  return loading;
}

/**
 * Plays through a Web Audio context.
 *
 * The host creates the AudioContext and passes it in. Browsers start a context suspended until the user has
 * interacted with the page: call `output.resume()` (or `audioContext.resume()`) from a click or key handler.
 * While the context is not running the engine carries on exactly the same; the sound is simply not heard.
 *
 * With AudioWorklet support the samples go to a worklet processor through its message port (its code is
 * inlined here and loaded from a Blob URL); otherwise each tick becomes an AudioBufferSourceNode scheduled
 * back to back. Either way the sound lags the engine by a fixed latency, and after a stall the output
 * re-synchronises to that latency instead of letting the delay pile up.
 */
export class AudioOutput extends OutputBase {
  /**
   * @param {AudioContext} audioContext
   * @param {{ latency?: number, maxLatency?: number, useWorklet?: boolean, destination?: AudioNode }} [options]
   *   latency     seconds the sound lags the engine (default 0.08)
   *   maxLatency  when more than this is queued the output skips ahead (default latency + 0.15)
   *   useWorklet  false to always use scheduled buffers
   *   destination where to connect (default audioContext.destination)
   */
  constructor(audioContext, { latency = 0.08, maxLatency, useWorklet = true, destination } = {}) {
    if (!audioContext) throw new Error('AudioOutput needs an AudioContext');
    super(audioContext.sampleRate);
    this._ctx = audioContext;
    this._latency = latency;
    this._maxLatency = maxLatency ?? latency + 0.15;
    this._disposed = false;
    /** 'pending' while the worklet loads, then 'worklet' or 'fallback'. */
    this.mode = 'pending';
    /** The latest report of the worklet: { fill, underruns, resyncs }. */
    this.stats = { fill: 0, underruns: 0, resyncs: 0 };
    this._node = null;
    this._needsReset = true;
    // fallback scheduler
    this._baseTime = 0;
    this._scheduled = 0;
    this._fadeIn = true;
    /** @type {{ source: object, when: number, end: number }[]} buffers that have not finished playing */
    this._sources = [];

    this._gain = audioContext.createGain();
    this._gain.connect(destination ?? audioContext.destination);
    this._applyGain(true);

    const g = globalThis;
    if (useWorklet && audioContext.audioWorklet && typeof g.AudioWorkletNode === 'function'
      && typeof g.Blob === 'function' && typeof g.URL?.createObjectURL === 'function') {
      /** Resolves when the output has settled on a way to play. */
      this.ready = loadWorkletModule(audioContext).then(() => {
        if (this._disposed) return;
        this._node = new g.AudioWorkletNode(audioContext, WORKLET_NAME, {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          processorOptions: {
            targetSamples: Math.round(this._latency * this.sampleRate),
            maxSamples: Math.round(this._maxLatency * this.sampleRate),
          },
        });
        this._node.port.onmessage = (e) => {
          if (e.data?.type === 'stats') this.stats = { fill: e.data.fill, underruns: e.data.underruns, resyncs: e.data.resyncs };
        };
        this._node.connect(this._gain);
        this.mode = 'worklet';
      }).catch(() => {
        this.mode = 'fallback';
      });
    } else {
      this.mode = 'fallback';
      this.ready = Promise.resolve();
    }
  }

  get audioContext() { return this._ctx; }

  /** Resumes the AudioContext; call from a user gesture. */
  resume() {
    return this._ctx.state === 'running' || typeof this._ctx.resume !== 'function' ? Promise.resolve() : this._ctx.resume();
  }

  _applyGain(immediately = false) {
    if (!this._gain) return;
    const param = this._gain.gain;
    const value = this.gain;
    if (!immediately && typeof param.setTargetAtTime === 'function') param.setTargetAtTime(value, this._ctx.currentTime, 0.015);
    else param.value = value;
  }

  tick(mixer) {
    const n = this._nextCount();
    const chunk = new Float32Array(n);
    // Rendered even when nobody can hear it, so the synth's envelopes are where they should be on resume.
    mixer.renderTick(chunk, n);
    if (this._disposed) return;
    if (this._ctx.state !== 'running' || this.mode === 'pending') {
      this._needsReset = true;
      return;
    }
    if (this.mode === 'worklet') {
      if (this._needsReset) {
        this._needsReset = false;
        this._node.port.postMessage({ type: 'reset' });
      }
      this._node.port.postMessage({ type: 'chunk', samples: chunk }, [chunk.buffer]);
    } else {
      this._schedule(chunk);
    }
  }

  /** Fallback: one AudioBufferSourceNode per tick, each starting exactly where the one before ends. */
  _schedule(chunk) {
    const ctx = this._ctx;
    const now = ctx.currentTime;
    const sources = this._sources;
    while (sources.length && sources[0].end <= now) sources.shift();
    let when = this._baseTime + this._scheduled / this.sampleRate;
    if (this._needsReset || when < now + 0.004) {
      // first chunk, or the engine stalled for longer than the latency: start over at the fixed latency
      this._needsReset = false;
      this._baseTime = now + this._latency;
      this._scheduled = 0;
      this._fadeIn = true;
      when = this._baseTime;
    } else if (when > now + this._maxLatency) {
      // the engine got ahead (it caught up in a burst): take back what is queued beyond the latency and
      // carry on from there, rather than let the delay stay
      const cut = now + this._latency;
      while (sources.length && sources[sources.length - 1].when >= cut) {
        const dropped = sources.pop();
        try {
          dropped.source.stop();
        } catch {
          // a source that cannot be stopped any more just plays out
        }
      }
      this._baseTime = sources.length ? sources[sources.length - 1].end : cut;
      this._scheduled = 0;
      this._fadeIn = true;
      when = this._baseTime;
    }
    if (this._fadeIn) {
      this._fadeIn = false;
      const ramp = Math.min(64, chunk.length);
      for (let i = 0; i < ramp; i++) chunk[i] *= i / ramp;
    }
    const buffer = ctx.createBuffer(1, chunk.length, this.sampleRate);
    if (typeof buffer.copyToChannel === 'function') buffer.copyToChannel(chunk, 0);
    else buffer.getChannelData(0).set(chunk);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this._gain);
    source.start(when);
    this._scheduled += chunk.length;
    sources.push({ source, when, end: when + chunk.length / this.sampleRate });
  }

  dispose() {
    this._disposed = true;
    try {
      this._node?.port.postMessage({ type: 'reset' });
      this._node?.disconnect();
      for (const { source } of this._sources) source.stop?.();
      this._gain?.disconnect();
    } catch {
      // the context may already be closed
    }
    this._node = null;
  }
}
