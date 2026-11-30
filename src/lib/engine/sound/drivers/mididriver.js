// The interface between the SCI music code and a sound driver (ScummVM's MidiPlayer, sound/drivers/mididriver.h),
// plus what a software synthesizer adds here: rendering samples.
//
// Music patches in SCI games:
//   patch 1   MT-32          patch 3   AdLib          patch 101  CMS / PCjr (later PCjr drivers)
//
// Timing: ScummVM's drivers call the music code from their own timer (250 Hz for the OPL emulator, 60 Hz for
// the PCjr driver). Here the engine clock drives everything: once per 60 Hz tick the music code runs
// (SciMusic.onTick), then the driver's onTimer(), then the output renders one tick of samples.

import { ResourceType } from '../../../core/resource-types.js';

export const MIDI_CHANNELS = 16;
export const MIDI_RHYTHM_CHANNEL = 9;

/* Special SCI sound stuff */
export const SCI_MIDI_TIME_EXPANSION_PREFIX = 0xf8;
export const SCI_MIDI_TIME_EXPANSION_LENGTH = 240;

export const SCI_MIDI_EOT = 0xfc;
export const SCI_MIDI_SET_SIGNAL = 0xcf;
export const SCI_MIDI_SET_POLYPHONY = 0x4b;
export const SCI_MIDI_RESET_ON_SUSPEND = 0x4c;
export const SCI_MIDI_CHANNEL_MUTE = 0x4e;
export const SCI_MIDI_SET_REVERB = 0x50;
export const SCI_MIDI_HOLD = 0x52;
export const SCI_MIDI_CUMULATIVE_CUE = 0x60;
export const SCI_MIDI_CHANNEL_SOUND_OFF = 0x78; /* all-sound-off for Bn */
export const SCI_MIDI_CHANNEL_NOTES_OFF = 0x7b; /* all-notes-off for Bn */

/** If this is the parameter of 0xCF, the loop point is set here */
export const SCI_MIDI_SET_SIGNAL_LOOP = 0x7f;

/** One SCI tick in microseconds: the time base of the song data. */
export const SCI_TICK_USEC = 16667;

/** Packs a MIDI message the way ScummVM passes them around: status | op1 << 8 | op2 << 16. */
export function packMidi(status, firstOp = 0, secondOp = 0) {
  return (status & 0xff) | ((firstOp & 0xff) << 8) | ((secondOp & 0xff) << 16);
}

/** The music device types of ScummVM's MusicType that exist here. */
export const MusicType = Object.freeze({ Null: 'none', AdLib: 'adlib', PCJr: 'pcjr', PCSpeaker: 'pcspeaker' });

export { ResourceType };

/**
 * Base class of the sound drivers. A driver takes MIDI messages on 16 channels and, if it is a software
 * synthesizer, renders mono 16-bit samples at the sample rate it was told.
 */
export class MidiPlayer {
  /** @param {number} version a SciVersion: the game's DoSound type */
  constructor(version) {
    this._version = version;
    this._reverb = -1;
    this._sampleRate = 44100;
  }

  /**
   * Loads the driver's patch and resets it.
   * @param {{ find(type: number, number: number): Uint8Array|null }} resMan
   * @returns {number} 0 when the driver is ready, anything else when it cannot be used (missing patch)
   */
  open(resMan) { return 0; } // eslint-disable-line no-unused-vars

  close() {}

  /**
   * Sends a MIDI message: `send(packed)` with status | op1 << 8 | op2 << 16, or `send(status, op1, op2)`.
   * @param {number} b
   * @param {number} [firstOp]
   * @param {number} [secondOp]
   */
  send(b, firstOp, secondOp) { // eslint-disable-line no-unused-vars
  }

  /** A system exclusive message (the bytes between 0xF0 and 0xF7). The synth drivers here ignore them. */
  sysEx(data) {} // eslint-disable-line no-unused-vars

  /**
   * The interval of the driver's timer in microseconds. The engine calls the music code once per 60 Hz tick,
   * so this is one tick for every driver (ScummVM: 4000 for AdLib, 16666 for PCjr).
   */
  getBaseTempo() { return SCI_TICK_USEC; }

  hasRhythmChannel() { return false; }

  /** The device type: which track of a SCI1 sound, or which device bit of a SCI0 sound header, this driver plays. */
  getPlayId() { return 0; }
  getPolyphony() { return 0; }
  getFirstChannel() { return 0; }
  getLastChannel() { return 15; }

  /** @param {number} volume master volume 0..15 */
  setVolume(volume) {} // eslint-disable-line no-unused-vars
  getVolume() { return 0; }

  /** The current reverb, or -1 when no reverb is active. */
  getReverb() { return this._reverb; }
  /** Sets the current reverb, used mainly in MT-32. */
  setReverb(reverb) { this._reverb = reverb; }

  /** Sound on / off (kDoSound mute). */
  playSwitch(play) {
    if (!play) {
      // Send "All Sound Off" on all channels
      for (let i = 0; i < MIDI_CHANNELS; ++i) this.send(0xb0 + i, SCI_MIDI_CHANNEL_NOTES_OFF, 0);
    }
  }

  /**
   * Prepares the driver for the playback of SCI0 midi tracks. The main purpose is the assignment of voices
   * ("hardware" sound channels) to the 16 midi parts. This is basically the predecessor of the 0x4B midi event.
   * @param {Uint8Array} header the SCI0 sound header
   */
  initTrack(header) {} // eslint-disable-line no-unused-vars

  /** Called once per engine tick, after the music code ran (note ages, envelopes). */
  onTimer() {}

  /** The music device type, a MusicType value. */
  getMusicType() { return MusicType.Null; }

  /** Reloads the patch data after the resource was edited while the game runs. */
  reloadPatch(resMan) {} // eslint-disable-line no-unused-vars

  // ---- synthesis ----

  /** @param {number} rate the sample rate generateSamples() renders at */
  setSampleRate(rate) { this._sampleRate = rate; }
  getSampleRate() { return this._sampleRate; }

  /**
   * Renders the next `length` mono samples.
   * @param {Int16Array} buffer
   * @param {number} length
   */
  generateSamples(buffer, length) {
    buffer.fill(0, 0, length);
  }
}
