// Digital audio outside the sound resources: AudioPlayer (kDoAudio: speech and sound effect clips from the
// audio volumes, SCI1.1) and Sync (kDoSync: lip-sync cues). Port of ScummVM's sound/audio.cpp and sound/sync.cpp.
//
// The clips are found and decoded with the repo's own code: resources/audio-map.js (the audio maps and
// resource.aud / resource.sfx), resources/audio.js (SOL, WAV and raw containers, DPCM).
//
// Left out of audio.cpp: CD audio tracks (audioCd*; kDoCdAudio answers as ScummVM does without a CD), the
// fan-made "sciAudio" MP3 player hooked into file writes (handleFanmadeSciAudio), ScummVM's compressed
// audio volumes (MP3 / Vorbis / FLAC) and Mac 'snd ' resources.

import { ResourceType } from '../../core/resource-types.js';
import { readAudio } from '../../resources/audio.js';
import { listAudio, getAudioClip } from '../../resources/audio-map.js';
import { SYNC_MARKER } from '../../resources/sync.js';
import { SIGNAL_OFFSET } from './midiparser.js';
import { SoundType, makeSampleStream, streamLengthInTicks } from './output.js';

// AudioCommands: the subfunctions of kDoAudio
export const kSciAudioWPlay = 1; /* Loads an audio stream */
export const kSciAudioPlay = 2; /* Plays an audio stream */
export const kSciAudioStop = 3; /* Stops an audio stream */
export const kSciAudioPause = 4; /* Pauses an audio stream */
export const kSciAudioResume = 5; /* Resumes an audio stream */
export const kSciAudioPosition = 6; /* Return current position in audio stream */
export const kSciAudioRate = 7; /* Return audio rate */
export const kSciAudioVolume = 8; /* Return audio volume */
export const kSciAudioLanguage = 9; /* Return audio language */
export const kSciAudioCD = 10; /* Plays SCI1.1 CD audio */

// AudioSyncCommands: the subfunctions of kDoSync
export const kSciAudioSyncStart = 0;
export const kSciAudioSyncNext = 1;
export const kSciAudioSyncStop = 2;

export const AUDIO_VOLUME_MAX = 127;

/** Resource type numbers of the clips addressed by module + noun / verb / condition / sequence. */
export const kResourceTypeAudio36 = 18;
export const kResourceTypeSync36 = 19;

/** The module number of plain (numbered) audio: the main audio map. */
export const SFX_MODULE = 65535;

const tupleKey = (number, noun, verb, cond, seq) => `${number}:${noun}:${verb}:${cond}:${seq}`;

/**
 * Finds audio clips for the engine: plain Audio resources, the clips of the main audio map, and the
 * speech clips ("audio36") with their lip-sync data ("sync36") in the audio volumes.
 *
 * Beyond the engine contract this uses `s.resMan.game` (the Game, for the audio volume files) when it is
 * there. A resource manager can also provide the clips itself with
 *   findAudio36(module, noun, verb, cond, seq) -> { bytes, syncSize } | Uint8Array | null
 *   findSync36(module, noun, verb, cond, seq)  -> Uint8Array | null     (the bare list of time / cue pairs)
 */
export class AudioSource {
  constructor(s) {
    this._s = s;
    /** @type {Map<string, object>|null} "number" or "number:noun:verb:cond:seq" -> listAudio() entry */
    this._index = null;
    this._unsubscribe = s.resMan.onChange?.(({ type }) => {
      if (type === ResourceType.AudioMap || type === ResourceType.Audio || type === -1) this._index = null;
    }) ?? null;
  }

  dispose() {
    if (typeof this._unsubscribe === 'function') this._unsubscribe();
    this._unsubscribe = null;
  }

  _getIndex() {
    if (this._index) return this._index;
    const index = new Map();
    const game = this._s.resMan.game;
    if (game && typeof game.readFile === 'function') {
      let entries = [];
      try {
        entries = listAudio(game);
      } catch (e) {
        this._s.warn?.(`The audio maps cannot be read: ${e.message}`);
      }
      for (const entry of entries) {
        if (entry.volume === null) continue; // loose Audio resources come from resMan.find()
        const b = entry.base36;
        const key = b ? tupleKey(entry.number, b.noun, b.verb, b.cond, b.seq) : String(entry.number);
        if (!index.has(key)) index.set(key, entry);
      }
    }
    this._index = index;
    return index;
  }

  _clip(entry) {
    try {
      return { bytes: getAudioClip(this._s.resMan.game, entry), syncSize: entry.syncSize ?? 0 };
    } catch (e) {
      this._s.warn?.(e.message);
      return null;
    }
  }

  /** A plain audio clip (module 65535). @returns {{ bytes: Uint8Array, syncSize: number }|null} */
  findAudio(number) {
    const res = this._s.resMan.find(ResourceType.Audio, number);
    if (res) return { bytes: res, syncSize: 0 };
    const entry = this._getIndex().get(String(number));
    return entry ? this._clip(entry) : null;
  }

  hasAudio(number) {
    return this._s.resMan.has?.(ResourceType.Audio, number) || !!this._s.resMan.find(ResourceType.Audio, number)
      || this._getIndex().has(String(number));
  }

  /** A speech clip. @returns {{ bytes: Uint8Array, syncSize: number }|null} */
  findAudio36(module, noun, verb, cond, seq) {
    const resMan = this._s.resMan;
    if (typeof resMan.findAudio36 === 'function') {
      const r = resMan.findAudio36(module, noun, verb, cond, seq);
      if (!r) return null;
      return r instanceof Uint8Array ? { bytes: r, syncSize: 0 } : r;
    }
    const entry = this._getIndex().get(tupleKey(module, noun, verb, cond, seq));
    return entry ? this._clip(entry) : null;
  }

  hasAudio36(module, noun, verb, cond, seq) {
    if (typeof this._s.resMan.findAudio36 === 'function') return !!this._s.resMan.findAudio36(module, noun, verb, cond, seq);
    return this._getIndex().has(tupleKey(module, noun, verb, cond, seq));
  }

  /** The lip-sync data of a speech clip: the bare list of (time, cue) pairs. @returns {Uint8Array|null} */
  findSync36(module, noun, verb, cond, seq) {
    const resMan = this._s.resMan;
    if (typeof resMan.findSync36 === 'function') return resMan.findSync36(module, noun, verb, cond, seq) ?? null;
    const entry = this._getIndex().get(tupleKey(module, noun, verb, cond, seq));
    if (!entry || !entry.syncSize) return null;
    const clip = this._clip(entry);
    if (!clip) return null;
    const bytes = clip.bytes;
    // In the volume the list sits behind the bytes 0x8E 0x00 (resource type and a zero header size).
    if (bytes.length < 2 || bytes[0] !== SYNC_MARKER) return null;
    return bytes.subarray(2, Math.min(bytes.length, entry.syncSize));
  }
}

export class AudioPlayer {
  /**
   * @param {object} s the engine state
   * @param {import('./output.js').SoundMixer} mixer
   * @param {AudioSource} source
   */
  constructor(s, mixer, source) {
    this._s = s;
    this._mixer = mixer;
    this._source = source;
    this._audioRate = 11025;
    this._audioHandle = 0;
    this._wPlayFlag = false;
    this._playCounter = 0;
    /** What is playing: { module, number }, for saved games. */
    this._current = null;
  }

  /**
   * The audio part of a saved game: the clip that is playing and how far it has got. (ScummVM stops the
   * audio when a game is loaded; here it carries on, so that a script waiting for the end of a line of
   * speech finds it where it was.)
   */
  saveState() {
    const active = this._mixer.isSoundHandleActive(this._audioHandle);
    return {
      audioRate: this._audioRate,
      wPlayFlag: this._wPlayFlag,
      playCounter: this._playCounter,
      current: active && this._current ? {
        ...this._current,
        ticks: this._mixer.getSoundElapsedTicks(this._audioHandle),
        paused: this._mixer.isHandlePaused(this._audioHandle),
      } : null,
    };
  }

  loadState(state) {
    this.stopAllAudio();
    this._current = null;
    if (!state) return;
    this._wPlayFlag = !!state.wPlayFlag;
    this._playCounter = state.playCounter ?? 0;
    const current = state.current;
    if (current) {
      const audio = this.getAudioStream(current.number, current.module);
      if (audio) {
        const soundType = (current.module === SFX_MODULE) ? SoundType.SFX : SoundType.Speech;
        this._audioHandle = this._mixer.playStream(soundType, audio.stream, { startTicks: current.ticks });
        if (current.paused) this._mixer.pauseHandle(this._audioHandle, true);
        this._current = { module: current.module, number: current.number };
      }
    }
    this._audioRate = state.audioRate ?? this._audioRate;
  }

  setAudioRate(rate) { this._audioRate = rate; }
  getAudioRate() { return this._audioRate; }
  getAudioHandle() { return this._audioHandle; }

  stopAllAudio() {
    this.stopAudio();
  }

  /** @returns {number} the length of the sample in ticks, 0 when there is none */
  startAudio(module, number) {
    const audio = this.getAudioStream(number, module);

    if (audio) {
      this._wPlayFlag = false;
      const soundType = (module === SFX_MODULE) ? SoundType.SFX : SoundType.Speech;
      this._mixer.stopHandle(this._audioHandle);
      this._audioHandle = this._mixer.playStream(soundType, audio.stream);
      this._current = { module, number };
      return audio.sampleLen;
    }
    // Don't throw a warning in this case. getAudioStream() already has. Some games
    // do miss audio entries (perhaps because of a typo, or because they were simply
    // forgotten).
    return 0;
  }

  wPlayAudio(module, tuple) {
    // Get the audio sample length and set the wPlay flag so we return 0 on
    // position. SSCI pre-loads the audio here, but it's much easier for us to
    // just get the sample length and return that. wPlayAudio should *not*
    // actually start the sample.

    const audio = this.getAudioStream(tuple, module);
    if (!audio) this._s.warn?.(`wPlayAudio: unable to create stream for audio tuple ${tuple}, module ${module}`);
    this._wPlayFlag = true;
    return audio ? audio.sampleLen : 0;
  }

  stopAudio() {
    this._mixer.stopHandle(this._audioHandle);
  }

  pauseAudio() {
    this._mixer.pauseHandle(this._audioHandle, true);
  }

  resumeAudio() {
    this._mixer.pauseHandle(this._audioHandle, false);
  }

  /** @returns {number} the position in ticks; 0 for a sample that is loaded but not started; -1 when done */
  getAudioPosition() {
    if (this._mixer.isSoundHandleActive(this._audioHandle)) return this._mixer.getSoundElapsedTicks(this._audioHandle); // elapsed time in ticks
    else if (this._wPlayFlag) return 0; // Sound has "loaded" so return that it hasn't started
    return -1; // Sound finished
  }

  /**
   * Decodes a clip.
   * @param {number} number the audio number, or for speech the noun / verb / condition / sequence packed
   *   into 32 bits (noun in the top byte)
   * @param {number} volume the module: 65535 for plain audio, else the number of the speech's audio map
   * @returns {{ stream: import('./output.js').SampleStream, sampleLen: number }|null} sampleLen in ticks
   */
  getAudioStream(number, volume) {
    let clip;

    if (volume === SFX_MODULE) {
      clip = this._source.findAudio(number);
      if (!clip) {
        this._s.warn?.(`Failed to find audio entry ${number}`);
        return null;
      }
    } else {
      const noun = (number >>> 24) & 0xff;
      const verb = (number >>> 16) & 0xff;
      const cond = (number >>> 8) & 0xff;
      const seq = number & 0xff;
      clip = this._source.findAudio36(volume, noun, verb, cond, seq);
      if (!clip) {
        this._s.warn?.(`Failed to find audio entry (${volume}, ${noun}, ${verb}, ${cond}, ${seq})`);
        return null;
      }
    }

    let audio;
    try {
      audio = readAudio(clip.bytes, this._s.version, { syncSize: clip.syncSize });
    } catch (e) {
      this._s.warn?.(`Audio ${number} cannot be played: ${e.message}`);
      return null;
    }
    if (!audio.samples.length || !(audio.frequency > 0)) return null;

    // (SOL and raw audio set the player's rate, as in ScummVM)
    if (audio.format !== 'wav') this._audioRate = audio.frequency;

    const stream = makeSampleStream(audio.samples, audio.frequency, audio.stereo);
    let sampleLen;
    if (audio.format === 'wav') {
      // Calculate samplelen from WAVE header
      sampleLen = Math.floor(stream.data.length * 60 / audio.frequency);
    } else {
      sampleLen = streamLengthInTicks(stream); // we translate msecs to ticks
    }

    return { stream, sampleLen };
  }

  // ---- CD audio: there is no CD ----

  audioCdPlay() { return 0; }
  audioCdStop() {}
  audioCdUpdate() {}
  /** -1: the track is done playing */
  audioCdPosition() { return -1; }

  incrementPlayCounter() {
    this._playCounter = (this._playCounter + 1) & 0xffff;
  }

  getPlayCounter() { return this._playCounter; }

  /** Whether a clip exists (kResCheck for audio and its 36-tuples). */
  hasAudio(number) { return this._source.hasAudio(number); }
}

/**
 * Sync gives access to the lip-sync data of a speech clip: Sync resources, or the data in front of a clip in
 * the audio volume.
 */
export class Sync {
  /**
   * @param {object} s the engine state
   * @param {AudioSource} source
   */
  constructor(s, source) {
    this._s = s;
    this._source = source;
    /** @type {Uint8Array|null} */
    this._resource = null;
    this._offset = 0;
    this._id = null;
  }

  /** The lip-sync data being stepped through and the place in it, for saved games. */
  saveState() {
    return this._resource && this._id ? { id: { ...this._id }, offset: this._offset } : null;
  }

  loadState(state) {
    this.stop();
    if (!state) return;
    this._find(state.id);
    this._offset = this._resource ? state.offset : 0;
  }

  _find(id) {
    if (id.module !== undefined) this._resource = this._source.findSync36(id.module, id.noun, id.verb, id.cond, id.seq);
    else this._resource = this._s.resMan.find(ResourceType.Sync, id.number) ?? null;
    this._id = this._resource ? id : null;
  }

  /**
   * @param {{ number: number }|{ module: number, noun: number, verb: number, cond: number, seq: number }} id
   *   a Sync resource number, or the tuple of a speech clip
   * @param {number} syncObjAddr
   */
  start(id, syncObjAddr) {
    const s = this._s;
    this._find(id);
    this._offset = 0;

    if (this._resource) {
      s.writeSelector(syncObjAddr, s.sel.syncCue, 0);
    } else {
      s.warn?.(`Sync::start: failed to find resource ${id.module !== undefined ? `${id.module}:${id.noun},${id.verb},${id.cond},${id.seq}` : id.number}`);
      // Notify the scripts to stop sound sync
      s.writeSelector(syncObjAddr, s.sel.syncCue, SIGNAL_OFFSET);
    }
  }

  next(syncObjAddr) {
    const res = this._resource;
    if (res && (this._offset < res.length - 1)) {
      const s = this._s;
      let syncCue = 0xffff;
      const syncTime = res[this._offset] | (res[this._offset + 1] << 8);

      this._offset += 2;

      if ((syncTime !== 0xffff) && (this._offset < res.length - 1)) {
        syncCue = res[this._offset] | (res[this._offset + 1] << 8);
        this._offset += 2;
      }

      s.writeSelector(syncObjAddr, s.sel.syncTime, syncTime);
      s.writeSelector(syncObjAddr, s.sel.syncCue, syncCue);
    }
  }

  stop() {
    this._resource = null;
    this._id = null;
  }
}
