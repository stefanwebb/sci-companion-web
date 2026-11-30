// The sound module of the engine: music and sound effects (kDoSound), digital audio (kDoAudio) and lip-sync
// (kDoSync) for SCI0 early to SCI1.1.
//
//   const sound = createSound(s, { driver: 'adlib', output });   // the engine keeps it as s.sound
//   sound.onTick();                                               // once per 60 Hz tick of the engine clock
//
// Everything is sequenced by onTick() alone, so a game behaves the same with a sound card, with the null
// output, and under a virtual clock.

import { SciVersion } from '../sci-version.js';
import { ResourceType } from '../../core/resource-types.js';
import { SciMusic } from './music.js';
import { SoundCommandParser } from './soundcmd.js';
import { AudioPlayer, AudioSource, Sync, kResourceTypeAudio36, kResourceTypeSync36 } from './audio.js';
import { SoundMixer, NullOutput, SoundType } from './output.js';

export { SoundResource } from './sound-resource.js';
export { MidiParser_SCI, SIGNAL_OFFSET } from './midiparser.js';
export { SciMusic, MusicEntry, SoundStatus, ChannelRemapping } from './music.js';
export { SoundCommandParser } from './soundcmd.js';
export { AudioPlayer, Sync } from './audio.js';
export { SoundMixer, SoundType, NullOutput, BufferOutput, AudioOutput } from './output.js';
export { MidiPlayer, MusicType } from './drivers/mididriver.js';
export { MidiPlayer_AdLib } from './drivers/adlib.js';
export { MidiPlayer_PCJr, MidiPlayer_PCSpeaker } from './drivers/pcjr.js';
export { MidiPlayer_Null } from './drivers/null.js';
export { OPL } from './drivers/opl.js';

/** The music devices `createSound` knows by name. */
export const SOUND_DRIVERS = Object.freeze(['adlib', 'pcjr', 'pcspeaker', 'none']);

export class SciSound {
  /**
   * @param {object} s the engine state
   * @param {object} [options]
   * @param {'adlib'|'pcjr'|'pcspeaker'|'none'|import('./drivers/mididriver.js').MidiPlayer} [options.driver]
   *   the music device: which synthesizer plays and which track of a sound resource it plays (default 'adlib').
   *   A MidiPlayer instance can be passed instead (tests pass a recording MidiPlayer_Null).
   * @param {object|null} [options.output] an AudioOutput, BufferOutput or NullOutput (default: a NullOutput)
   * @param {boolean} [options.preferDigitalSfx] SCI1.1: play the digital version of a sound effect when
   *   the game has both (default true, as in ScummVM)
   */
  constructor(s, { driver = 'adlib', output = null, preferDigitalSfx = true } = {}) {
    this._s = s;
    /** The DoSound generation of the game. */
    this.soundVersion = s.features.detectDoSoundType();
    this.useDigitalSFX = !!preferDigitalSfx;

    /** @type {SoundMixer} */
    this.mixer = new SoundMixer();
    this.output = output ?? new NullOutput();

    /** @type {SciMusic} */
    this.music = new SciMusic(s, this.soundVersion, this.useDigitalSFX, this.mixer);
    this.music.init(driver);
    this.music._pMidiDrv.setSampleRate(this.output.sampleRate);

    this._audioSource = new AudioSource(s);
    /** @type {AudioPlayer} */
    this.audio = new AudioPlayer(s, this.mixer, this._audioSource);
    /** @type {Sync} */
    this.sync = new Sync(s, this._audioSource);
    /** @type {SoundCommandParser} */
    this.soundCmd = new SoundCommandParser(s, this.music, this.audio, this.soundVersion, this.useDigitalSFX);

    /** Ticks seen so far. */
    this.ticks = 0;
    this._disposed = false;

    this._unsubscribe = s.resMan.onChange?.(({ type, number }) => {
      // An instrument patch was edited while the game runs
      if ((type === ResourceType.Patch && (number === 3 || number === 101)) || type === -1) this.music.reloadPatch();
    }) ?? null;
  }

  /** The sound driver (a MidiPlayer). */
  get driver() { return this.music._pMidiDrv; }

  /** The music device in use: 'adlib', 'pcjr', 'pcspeaker' or 'none' (also when the wanted driver had no patch). */
  get musicType() { return this.music.soundGetMusicType(); }

  /**
   * One tick (1/60 s) of the engine clock has passed. The engine calls this exactly once per tick: it plays
   * the songs' events of that tick, runs the fades, and renders the tick's samples to the output.
   */
  onTick() {
    if (this._disposed) return;
    this.ticks++;
    this.music.onTick();
    this.music._pMidiDrv.onTimer();
    this.output.tick(this.mixer);
  }

  /**
   * SCI0 games do not poll their sounds. The engine calls this from kGetEvent when
   * `s.features.detectDoSoundType() <= SciVersion.V0_LATE`: it carries signal, cues and the end of a sound
   * over to the sound objects.
   */
  updateSci0Cues() {
    if (this.soundVersion <= SciVersion.V0_LATE) this.soundCmd.updateSci0Cues();
  }

  /**
   * Pauses (true) or resumes (false) every sound; the calls count (ScummVM's SoundCommandParser::pauseAll,
   * used while a menu or a ScummVM dialog is open).
   */
  pauseAll(pause) {
    this.soundCmd.pauseAll(!!pause);
  }

  isGlobalPauseActive() { return this.soundCmd.isGlobalPauseActive(); }
  resetGlobalPauseCounter() { this.soundCmd.resetGlobalPauseCounter(); }

  /** @param {number} vol 0..15, the game's master volume (what kDoSound's MasterVolume sets) */
  setMasterVolume(vol) {
    this.soundCmd.setMasterVolume(Math.max(0, Math.min(15, vol | 0)));
  }

  getMasterVolume() { return this.music.soundGetMasterVolume(); }

  /** Stops every sound and forgets the playlist (the game restarts). */
  clearPlayList() {
    this.sync.stop();
    this.soundCmd.clearPlayList();
  }

  stopAllSounds() { this.soundCmd.stopAllSounds(); }

  /** For kLoad of a sound in SCI1.1: ResourceType.Audio when the digital clip is what will play. */
  getSoundResourceType(resourceNo) { return this.soundCmd.getSoundResourceType(resourceNo); }

  /**
   * kResCheck for audio: `audioResCheck(18, [module, noun, verb, cond, seq])` for a speech clip,
   * `audioResCheck(19, [...])` for its lip-sync data, `audioResCheck(ResourceType.Audio, [number])` for a
   * numbered clip (in a patch file or in the audio volume).
   * @param {number} type resource type without the 0x80 bit
   * @param {number[]} args
   * @returns {boolean}
   */
  audioResCheck(type, args) {
    if (type === kResourceTypeAudio36 || type === kResourceTypeSync36) {
      if (args.length < 5) return false;
      const [module, noun, verb, cond, seq] = [args[0], args[1] & 0xff, args[2] & 0xff, args[3] & 0xff, args[4] & 0xff];
      if (type === kResourceTypeAudio36) return this._audioSource.hasAudio36(module, noun, verb, cond, seq);
      return !!this._audioSource.findSync36(module, noun, verb, cond, seq);
    }
    if (type === ResourceType.Audio) return this._audioSource.hasAudio(args[0]);
    return this._s.resMan.has(type, args[0]);
  }

  /** Whether a digital sample started by kDoSound is playing. */
  isDigitalSamplePlaying() { return this.soundCmd.isDigitalSamplePlaying(); }

  /**
   * Switches to another output (for example from the null output to an AudioOutput once the user has
   * allowed audio). Playing sounds carry on: their state lives in the mixer, not in the output.
   * @param {object|null} output null for a NullOutput
   */
  setOutput(output) {
    this.output = output ?? new NullOutput();
    this.music._pMidiDrv.setSampleRate(this.output.sampleRate);
  }

  getOutput() { return this.output; }

  /**
   * The sound part of a saved game: sound on/off, master volume, reverb, the playlist with each song's
   * position, the audio clip that is playing and the lip-sync position. Plain data.
   */
  saveState() {
    // A game cannot be saved with its sounds paused by pauseAll(): they would come back paused for good.
    const paused = Math.max(0, this.music._globalPause);
    for (let i = 0; i < paused; i++) this.music.pauseAll(false);
    const state = {
      version: 1,
      music: this.music.saveState(),
      audio: this.audio.saveState(),
      sync: this.sync.saveState(),
      speechVolume: this.mixer.getVolumeForSoundType(SoundType.Speech),
    };
    for (let i = 0; i < paused; i++) this.music.pauseAll(true);
    return state;
  }

  /**
   * Restores what saveState() returned. The heap must be restored first: the songs that were playing are
   * started again through their sound objects and continue at the tick they were saved at.
   */
  loadState(state) {
    if (!state || !state.music) return;
    this.sync.stop();
    this.audio.stopAllAudio();
    this.mixer.stopAll();
    this.music.loadState(state.music);
    this.soundCmd.reconstructPlayList();
    this.audio.loadState(state.audio ?? null);
    this.sync.loadState(state.sync ?? null);
    if (state.speechVolume !== undefined) this.mixer.setVolumeForSoundType(SoundType.Speech, state.speechVolume);
  }

  /** Stops all sound. An output passed in by the host stays usable (the host disposes it). */
  dispose() {
    if (this._disposed) return;
    try {
      this.sync.stop();
      this.audio.stopAllAudio();
      this.music.clearPlayList();
      this.mixer.stopAll();
      this.music._pMidiDrv.close();
    } finally {
      this._disposed = true;
      this.mixer.setSynth(null);
      this._audioSource.dispose();
      if (typeof this._unsubscribe === 'function') this._unsubscribe();
      this._unsubscribe = null;
    }
  }
}

/**
 * Creates the sound module the engine stores as `s.sound`.
 * @param {object} s the engine state
 * @param {{ driver?: string|object, output?: object|null, preferDigitalSfx?: boolean }} [options]
 * @returns {SciSound}
 */
export function createSound(s, options = {}) {
  return new SciSound(s, options);
}
